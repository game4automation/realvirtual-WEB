// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2688 P0 / D8-D10: only an UNUSED follower must be inert. Direct position
 * commands still follow, latch on live release, and survive reset as today
 * (signals 5). Real drive ticks, no follower/physics mocks and no viewer/DOM.
 * Fixture pattern: drive-follow-position-endpositions.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { DriveDirection, RVDrive } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { clearLiveControl } from '../src/core/engine/rv-live-control';
import { driveParticipant } from '../src/plugins/des/rv-des-drive-participant';
import { toSnapshotData } from '../src/plugins/des/rv-snapshot-contract';
import type { DriveRunState } from '../src/plugins/des/rv-des-drive-state';

const DT = 0.02;
const START = 7;
const SPEED = 100;
const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  clearLiveControl();
  vi.restoreAllMocks();
});

function makeRig(withFollower: boolean) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Root'; scene.add(root);
  const node = new Object3D(); node.name = 'Axis'; root.add(node);
  node.userData.realvirtual = { Drive: { Direction: DriveDirection.LinearX } };
  if (withFollower) node.userData.realvirtual.Drive_FollowPosition = {};
  const registry = new NodeRegistry();
  const path = NodeRegistry.computeNodePath(node);
  registry.registerNode(path, node);
  const store = new SignalStore(); store.buildIndex();
  const drive = new RVDrive(node);
  drive.Direction = DriveDirection.LinearX;
  drive.StartPosition = START;
  drive.TargetSpeed = SPEED;
  drive.UseAcceleration = false;
  drive.initDrive();
  registry.register('Drive', path, drive);
  const reapply = new SignalReapplyRegistry();
  const follow = withFollower ? new RVDriveFollowPosition(node) : null;
  if (follow) {
    follow.init({ registry, signalStore: store, scene, root, transportManager: new RVTransportManager(), reapply });
    registry.register('Drive_FollowPosition', path, follow);
    disposers.push(() => follow.dispose());
  }
  return { drive, follow, store, reapply };
}
type Rig = ReturnType<typeof makeRig>;
type DriveSnapshot = Array<{ behaviors: Array<{ state: DriveRunState }> }>;

// Each case replays a prefix on a fresh rig, so a failed release cannot hide
// the independent reacquire/reset checks. "release" ends the second takeover.
const transitions = ['start', 'live takeover', 'live release', 'live reacquire', 'release', 'reset'] as const;
type Transition = typeof transitions[number];
function transition(rig: Rig, step: Transition): void {
  switch (step) {
    case 'live takeover': case 'live reacquire': rig.drive.liveControlled = true; break;
    case 'live release': case 'release': rig.drive.liveControlled = false; break;
    case 'reset': rig.drive.reset(); rig.reapply.reapplyAll(); break;
    case 'start': break;
  }
  rig.drive.update(DT);
}
function replayThrough(rig: Rig, last: Transition, beforeLast?: () => void): void {
  for (const step of transitions) {
    if (step === last) beforeLast?.();
    transition(rig, step);
    if (step === last) break;
  }
}

function moveTrace(drive: RVDrive, target: number) {
  drive.targetSpeed = SPEED;
  drive.startMove(target);
  return Array.from({ length: 100 }, () => {
    drive.update(DT);
    return { position: drive.currentPosition, speed: drive.currentSpeed, running: drive.isRunning };
  });
}

describe('plan-2688 P0: unused Drive_FollowPosition is inert', () => {
  it.each([false, true])('restores direct-command history (%s) identically on the same and a fresh instance', used => {
    const rig = makeRig(true);
    if (used) {
      rig.follow!.commandPosition(25);
      rig.follow!.neutralizePosition();
    }
    const participant = driveParticipant(new Map([['axis', rig.drive]]));
    const state = participant.capture() as DriveSnapshot;
    expect(state[0].behaviors[0].state.hasDirectCommand).toBe(used);
    const saved = toSnapshotData(state, { participant: participant.key, ...participant.schema });
    // This history belongs to the abandoned continuation, not the snapshot.
    rig.follow!.commandPosition(50);
    rig.follow!.neutralizePosition();
    const fresh = makeRig(true);
    const freshParticipant = driveParticipant(new Map([['axis', fresh.drive]]));
    for (const p of [participant, freshParticipant]) {
      expect(p.validate(saved)).toEqual([]);
      p.commit(p.prepare(saved));
      p.apply();
    }
    for (const step of ['live takeover', 'live release', 'live reacquire', 'release'] as const) {
      transition(rig, step);
      transition(fresh, step);
      expect(rig.follow!.holdPosition).toBe(fresh.follow!.holdPosition);
      expect(rig.drive.positionClaimedThisTick).toBe(fresh.drive.positionClaimedThisTick);
      expect(rig.drive.currentPosition).toBe(fresh.drive.currentPosition);
      expect(rig.drive.signedSpeed).toBe(fresh.drive.signedSpeed);
    }
    expect(rig.follow!.holdPosition).toBe(used ? START : null);
    expect(rig.drive.positionClaimedThisTick).toBe(used);
  });

  it('migrates an older v2 record without direct-command history to false before validation', () => {
    const rig = makeRig(true);
    const participant = driveParticipant(new Map([['axis', rig.drive]]));
    const state = participant.capture() as DriveSnapshot;
    delete state[0].behaviors[0].state.hasDirectCommand;
    const saved = toSnapshotData(state, { participant: participant.key, ...participant.schema });
    rig.follow!.commandEnable(false);
    rig.follow!.neutralizeEnable();
    expect(participant.version).toBe(2);
    expect(participant.validate(saved)).toEqual([]);
    participant.commit(participant.prepare(saved));
    participant.apply();
    transition(rig, 'live takeover');
    transition(rig, 'live release');
    expect(rig.follow!.holdPosition).toBeNull();
    expect(rig.drive.positionClaimedThisTick).toBe(false);
    // An explicitly malformed history is not treated as an old record.
    state[0].behaviors[0].state.hasDirectCommand = 1;
    expect(participant.validate(toSnapshotData(state, { participant: participant.key, ...participant.schema })))
      .not.toEqual([]);
  });

  it.each(transitions)('after %s neither holds/claims nor writes zero speed', last => {
    const rig = makeRig(true);
    const baseline = makeRig(false);
    // Prime the speed immediately before this checkpoint, so earlier broken
    // releases cannot make the independent reacquire/reset checks fail.
    // No Position/Enable reference or direct command is ever supplied.
    const speedWrites = vi.spyOn(rig.drive, 'setSignedSpeed');
    replayThrough(rig, last, () => { rig.drive.setSignedSpeed(23); speedWrites.mockClear(); });
    replayThrough(baseline, last, () => baseline.drive.setSignedSpeed(23));
    expect(rig.follow!.Position).toBeNull();
    expect(rig.follow!.Enable).toBeNull();
    expect(rig.follow!.directPosition).toBeNull();
    expect(rig.follow!.holdPosition).toBeNull();
    expect(rig.drive.positionClaimedThisTick).toBe(false);
    expect(speedWrites).not.toHaveBeenCalledWith(0);
    expect(rig.drive.currentSpeed).toBe(baseline.drive.currentSpeed);
    expect(rig.drive.currentPosition).toBe(baseline.drive.currentPosition);
    expect(rig.store.getAll().size).toBe(0);
  });

  it.each(transitions)('a direct startMove after %s reaches its target just like a drive without a follower', last => {
    const rig = makeRig(true);
    const baseline = makeRig(false);
    replayThrough(rig, last);
    replayThrough(baseline, last);
    const target = START + 40;
    const expected = moveTrace(baseline.drive, target);
    expect(baseline.drive.currentPosition, 'the control drive must reach the target').toBe(target);
    const actual = moveTrace(rig.drive, target);
    expect(actual).toEqual(expected);
    expect(rig.drive.currentPosition).toBe(target);
    expect(rig.drive.isRunning).toBe(false);
    expect(rig.drive.positionClaimedThisTick).toBe(false);
    expect(rig.follow!.holdPosition).toBeNull();
  });
});

describe('plan-2688 D9 regression: a used direct-position follower keeps its existing lifecycle', () => {
  it('follows commandPosition, holds on each live release, resumes on reacquire, and replays its held command after reset', () => {
    const rig = makeRig(true);
    const follow = rig.follow!;
    // Exercise the existing direct binding seam with non-identity conversion.
    follow.Scale = 2;
    follow.Offset = 3;
    follow.commandPosition(10);
    transition(rig, 'start');
    expect(rig.drive.currentPosition).toBe(23);
    expect(rig.drive.signedSpeed).toBeCloseTo((23 - START) / DT);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    expect(follow.holdPosition).toBeNull();

    follow.commandPosition(20);
    transition(rig, 'live takeover');
    expect(rig.drive.currentPosition).toBe(43);
    expect(rig.drive.signedSpeed).toBeCloseTo(20 / DT);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    follow.commandPosition(30);
    transition(rig, 'live release');
    expect(follow.directPosition).toBe(63);
    expect(follow.holdPosition).toBe(43);
    expect(rig.drive.currentPosition).toBe(43);
    expect(rig.drive.signedSpeed).toBe(0);
    expect(rig.drive.positionClaimedThisTick).toBe(true);

    transition(rig, 'live reacquire');
    expect(follow.holdPosition).toBeNull();
    expect(rig.drive.currentPosition).toBe(63);
    expect(rig.drive.signedSpeed).toBeCloseTo(20 / DT);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    follow.commandPosition(40);
    transition(rig, 'release');
    expect(follow.holdPosition).toBe(63);
    expect(rig.drive.currentPosition).toBe(63);
    expect(rig.drive.signedSpeed).toBe(0);
    expect(rig.drive.positionClaimedThisTick).toBe(true);

    // resetRunState clears the live latch; directPosition remains a held input.
    rig.drive.reset();
    expect(rig.drive.currentPosition).toBe(START);
    expect(follow.holdPosition).toBeNull();
    expect(follow.directPosition).toBe(83);
    rig.reapply.reapplyAll();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(83);
    expect(rig.drive.signedSpeed).toBeCloseTo((83 - START) / DT);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    expect(follow.holdPosition).toBeNull();
  });

  it('preserves direct Enable interlock and neutralisation of a used direct command', () => {
    const rig = makeRig(true);
    const follow = rig.follow!;
    follow.commandPosition(25);
    rig.drive.update(DT);
    follow.commandEnable(false);
    follow.commandPosition(50);
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(25);
    expect(rig.drive.signedSpeed).toBe(0);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    follow.neutralizeEnable();
    rig.drive.update(DT);
    expect(rig.drive.currentPosition).toBe(50);
    expect(rig.drive.positionClaimedThisTick).toBe(true);
    follow.neutralizePosition();
    expect(follow.directPosition).toBeNull();
    expect(rig.drive.signedSpeed).toBe(0);
    rig.drive.update(DT);
    expect(rig.drive.positionClaimedThisTick).toBe(false);
    const baseline = makeRig(false);
    baseline.drive.currentPosition = 50;
    baseline.drive.applyToNode();
    expect(moveTrace(rig.drive, 90)).toEqual(moveTrace(baseline.drive, 90));
    expect(rig.drive.currentPosition).toBe(90);
  });
});
