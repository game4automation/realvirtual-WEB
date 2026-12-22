// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Quaternion, type Object3D } from 'three';
import { RVDrive } from '../../engine/rv-drive';
import { axisOwner, claimAxes, releaseAxes } from '../../engine/rv-axis-ownership';
import { getComponentInstances } from '../../engine/rv-component-instances';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import { unityPositionToGltf } from '../../engine/rv-coordinate-utils';
import type { MaterialFlowSelf } from '../../material-flow/material-flow-self';
import { clearProblem, reportProblem } from '../../hmi/problems-store';
import type { RVStorageLocations } from '../rv-storage-locations';
import type { CyclePlan } from '../stacker-crane-time';
import { transferReference } from './storage-transfer-booking';
import type { TimedTransferMotionSnapshot } from './storage-transfer-timed-runtime';

const FIELDS = ['Travel', 'Lift', 'Fork'] as const;
interface Axis { drive: RVDrive; driveRef: string; home: number; up: number }
interface Section { end: number; to: number[] }
export const STORAGE_TRANSFER_DRIVES_PROBLEM_CODE = 'storage-transfer-drives-configuration';

/** DES-only visuals. One axes tween per section, never a whole-cycle set of future windows:
 * finalOnly's existing FF-exit settle must reach only the running section's end. */
export function timedTransferDrives(self: MaterialFlowSelf<any>, storage: RVStorageLocations) {
  const registry = (self.viewer as { registry: NodeRegistry }).registry;
  const owner = { type: 'StorageTransfer', id: registry.getAddressForNode(self.root) };
  const problemId = `storage-transfer-drives:${owner.id}`;
  let axes: Array<Axis | null> = [], sections: Section[] = [], index = 0;
  let eventId: number | null = null, next = 0, active = false;
  const problem = (error: unknown) => reportProblem({
    id: problemId, code: STORAGE_TRANSFER_DRIVES_PROBLEM_CODE, severity: 'warning',
    title: 'Storage transfer motion unavailable', componentType: 'StorageTransfer',
    detail: `${self.root.name}: ${String(error)}. Timed orders continue without visible motion.`,
  });
  const write = (values: readonly number[]) => {
    axes.forEach((axis, i) => {
      if (!axis) return;
      axis.drive.currentPosition = values[i];
      axis.drive.applyToNode();
    });
  };
  const drives = () => axes.flatMap(axis => axis ? [axis.drive] : []);
  const homes = () => axes.map(axis => axis?.home ?? 0);
  const directionInFrame = (drive: RVDrive, ref: Object3D) => {
    drive.node.updateWorldMatrix(true, false);
    const direction = drive.getAxis().applyQuaternion(drive.getHomeLocalQuaternion());
    if (drive.node.parent) direction.transformDirection(drive.node.parent.matrixWorld);
    return direction.applyQuaternion(ref.getWorldQuaternion(new Quaternion()).invert());
  };
  try {
    axes = FIELDS.map((field, i) => {
      if (self.root.userData.realvirtual?.StorageTransfer?.[`Drive${field}`] == null) return null;
      const node = transferReference(self, `Drive${field}`);
      const drive = getComponentInstances(node).find((c): c is RVDrive => c instanceof RVDrive);
      if (!drive || drive.isRotary || drive.getAxis().lengthSq() < 0.5) throw new Error(`Drive${field}: linear Drive required`);
      const driveRef = registry.getAddressForNode(node);
      if (!driveRef) throw new Error(`Drive${field}: address required`);
      const home = self.prop[`${field}Home`];
      if (typeof home !== 'number' || !Number.isFinite(home)) throw new Error(`${field}Home: finite mm required`);
      // Check the physical direction against the transfer frame, allowing reversed axes
      // and a locally rotated Drive. getAxis uses the shared direction table.
      const direction = directionInFrame(drive, self.root);
      const alignment = direction.getComponent(i);
      if (Math.abs(alignment) < 1 - 1e-5) throw new Error(`Drive${field}: wrong axis in transfer frame`);
      return { drive, driveRef, home, up: Math.sign(alignment) };
    });
    if (new Set(drives()).size !== drives().length) throw new Error('Drive references must be distinct');
  } catch (error) {
    releaseAxes(owner); axes = []; problem(error);
  }
  // Configuration is resolved once; snapshots include these axes even while idle.
  const snapshotDrives: readonly RVDrive[] = drives();
  // A temporary competing claim must not discard the resolved axes for this run.
  try {
    if (drives().length) { claimAxes(drives(), owner); write(homes()); releaseAxes(owner); }
  } catch (error) { problem(error); }

  const target = (slot: number | null) => axes.map(axis => {
    if (!axis) return 0;
    if (slot === null) return axis.home;
    const p = storage.poseOf(slot, axis.drive.node);
    if (!p) throw new Error(`Place ${slot}: pose missing`);
    // poseOf is physical mm in the Drive's current oriented frame, without scale
    // removal. Add the projected displacement to its current absolute position.
    return axis.drive.currentPosition + unityPositionToGltf(p.x, p.y, p.z)
      .dot(directionInFrame(axis.drive, axis.drive.node));
  });
  function arm(): void {
    if (index >= sections.length) {
      active = false; eventId = null; releaseAxes(owner); return;
    }
    const section = sections[index];
    const tween = self.axesTween(owner.id!, [{ at0: 0, at1: 1,
      axes: axes.flatMap((axis, i) => axis ? [{ driveRef: axis.driveRef,
        from: axis.drive.currentPosition, to: section.to[i] }] : []),
    }], 'scurve');
    const duration = Math.max(0, section.end - self.now);
    eventId = self.in(duration, 'ProcessComplete', null,
      { timed: 'motion', motion: ++next, ...(duration >= 0.001 ? tween : {}) });
  }
  function advance(): void {
    if (!active || sections[index].end > self.now) return;
    // A booking may win the same-time race with the barrier. Leave that barrier
    // to the token guard, just as after restore where we dropped its old handle.
    eventId = null;
    do {
      write(sections[index].to); index++;
    } while (index < sections.length && sections[index].end <= self.now);
    arm();
  }
  // Pausing finishes the visual section but keeps its original DES deadline. Cancel
  // its tween with its event and re-arm a data-only barrier so resume cannot rewind.
  const host = self.viewer as { on?: (event: 'simulation-pause-changed', fn: (p: { paused: boolean }) => void) => () => void };
  const offPause = drives().length ? host.on?.('simulation-pause-changed', p => {
    if (!p.paused || !active || eventId === null || drives().some(d => axisOwner(d) !== owner)) return;
    self.cancel(eventId); write(sections[index].to);
    eventId = self.in(Math.max(0, sections[index].end - self.now), 'ProcessComplete', null,
      { timed: 'motion', motion: next });
  }) : undefined;
  return {
    snapshotDrives: () => snapshotDrives,
    start(plan: CyclePlan, store: number | null, retrieve: number | null): void {
      if (!drives().length) return;
      try {
        claimAxes(drives(), owner);
        const atStore = target(store), atRetrieve = target(retrieve), home = homes();
        const stroke = self.prop.ForkLift;
        if (typeof stroke !== 'number' || !Number.isFinite(stroke) || stroke < 0) throw new Error('ForkLift: non-negative mm required');
        const lift = stroke * (axes[1]?.up ?? 1);
        const destinations = [...(store === null ? [] : [atStore]), ...(retrieve === null ? [] : [atRetrieve]), home];
        let elapsed = 0, move = 0, at = home, loaded = false, current = home.slice();
        sections = []; index = 0;
        const append = (end: number, to: number[]) => {
          current = to;
          sections.push({ end: self.now + end, to });
        };
        for (const step of plan.steps) {
          // Use the same cumulative full-step sums as the order machine. Summing
          // thirds could leave the final visual barrier a few ulps after booking.
          const end = elapsed + step.duration;
          if (step.kind === 'move') {
            at = destinations[move++];
            append(end, [at[0], at[1] + (loaded ? lift : 0), home[2]]);
          } else {
            const third = step.duration / 3;
            append(elapsed + third, [current[0], current[1], at[2]]);
            loaded = step.kind === 'pick';
            append(elapsed + 2 * third, [current[0], at[1] + (loaded ? lift : 0), current[2]]);
            append(end, [current[0], current[1], home[2]]);
          }
          elapsed = end;
        }
        active = true; arm(); clearProblem(problemId);
      } catch (error) {
        releaseAxes(owner); active = false; problem(error);
      }
    },
    process(data: { motion?: number }): void {
      if (!active || data.motion !== next) return;
      // The event is the authority even when no render or event-time settle ran.
      advance();
    },
    advance,
    snapshot(): TimedTransferMotionSnapshot {
      return { sections: sections.map(s => ({ end: s.end, to: s.to.slice() })), index, next, active };
    },
    restore(saved: TimedTransferMotionSnapshot): void {
      // restoreFull replaces the queue even without reset. Never cancel the old
      // handle: its number may now belong to a completely unrelated event.
      eventId = null;
      sections = saved.sections.map(s => ({ end: s.end, to: s.to.slice() }));
      index = saved.index; next = saved.next; active = saved.active;
      if (active) claimAxes(drives(), owner);
      else releaseAxes(owner);
      // The runner restores drive positions and the running tween separately.
      // Its queued barrier is authoritative; do not duplicate or re-time it here.
    },
    dispose(): void {
      offPause?.();
      // clearMUs releases claims before resetting the scheduler's ids. An old
      // controller must not cancel an unrelated event in the restarted queue.
      if (eventId !== null && drives().some(d => axisOwner(d) === owner)) self.cancel(eventId);
      active = false;
      // DES reset's safety net may already have released us. Never touch a new owner.
      if (drives().every(d => axisOwner(d) === null || axisOwner(d) === owner)) {
        if (drives().length) { claimAxes(drives(), owner); write(homes()); }
      }
      releaseAxes(owner); clearProblem(problemId);
    },
  };
}
