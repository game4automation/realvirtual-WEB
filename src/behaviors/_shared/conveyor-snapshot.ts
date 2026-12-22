// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { BehaviourSnapshotContext } from '../../core/material-flow/define-material-flow';
import { validateTransitState } from './transit-snapshot-validation';

import type { ConveyorLocal, ConveyorSelf } from '../Conveyor';
// Queue membership affects release and utilization; handles are bookkeeping only.
// lane: order and leg of every part on a belt that queues several parts.
export const conveyorRunState = ['blockedMUs', 'transitMUs', 'partAtSensor', 'partCount', 'lane'] as const;
// Handles/subscription are binding services, recreated by setup.
export const conveyorServices = ['beltHandle', 'interlock', 'runWakeSubscribed'] as const;
// Model geometry and timer are fingerprint protected; blockedTarget is the
// first output port, used only for diagnostics and reconstructed on refusal.
// runWasOn is resynchronized from the restored Flow.Run signal by onRestore.
// slots is the capacity derived from belt length and the PartLength / PartGap
// properties, recomputed by the runner (def.capacity) on every start.
// entryIds are my input snap ids (continuous entry gate), re-read from the scene on demand.
// commandedDrive tracks autonomous drive ownership for continuous teardown; it is
// reacquired on fixedUpdate and is not DES snapshot state.
export const conveyorDerived = ['belt', 'sensor', 'timer', 'blockedTarget', 'runWasOn', 'slots', 'entryIds', 'commandedDrive'] as const;
// Sensor/count also change on DES arrival and are captured above.
// waking only guards synchronous re-entrancy, never spans DES events.
export const conveyorScratch = ['waking'] as const;

type MuRef = { id: number; gen: number };
type SavedMU = { muRef: MuRef };
type Transit = SavedMU;
/** One lane part: its leg in metres along the belt (see conveyor-lane.ts). */
type SavedLeg = SavedMU & { from: number; t0: number; to: number };
interface ConveyorState {
  partAtSensor: boolean; partCount: number; blocked: SavedMU[]; transit: Transit[];
  /** Only written by a belt that queues several parts; absent = single zone. */
  lane?: SavedLeg[];
}

export function captureConveyor(local: ConveyorLocal, mus: ConveyorSelf['mus']): ConveyorState {
  const state: ConveyorState = {
    partAtSensor: local.partAtSensor, partCount: integer(local.partCount),
    blocked: local.blockedMUs.map(mu => ({ muRef: { id: mu.id, gen: integer(mu.generation) } })),
    transit: [...local.transitMUs.keys()].map(id => {
      const mu = mus.find(mu => mu.id === id);
      if (!mu) throw new Error(`Unknown Conveyor transit MU ${id}`);
      return { muRef: { id, gen: integer(mu.generation) } };
    }),
  };
  // A single-zone belt keeps the snapshot shape it always had.
  if (local.lane.length > 0) {
    state.lane = local.lane.map(e => ({
      muRef: { id: e.mu.id, gen: integer(e.mu.generation) }, from: finite(e.from), t0: finite(e.t0), to: finite(e.to),
    }));
  }
  return state;
}
function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid Conveyor snapshot number');
  return value;
}
/** Every lane part is a blocked or transit member, once; its leg is three finite numbers. */
function validateLane(saved: Record<string, unknown>): void {
  if (saved.lane === undefined) return;
  if (!Array.isArray(saved.lane) || !Array.isArray(saved.blocked) || !Array.isArray(saved.transit)) {
    throw new Error('Invalid Conveyor snapshot lane');
  }
  const key = (value: unknown): string => {
    const ref = record(record(value).muRef);
    return `${integer(ref.id)}:${integer(ref.gen)}`;
  };
  const members = new Set([...saved.blocked, ...saved.transit].map(key));
  const seen = new Set<string>();
  for (const value of saved.lane) {
    const leg = record(value);
    const k = key(leg);
    if (!members.has(k) || seen.has(k)) throw new Error('Invalid Conveyor snapshot lane member');
    seen.add(k);
    finite(leg.from); finite(leg.t0); finite(leg.to);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Conveyor snapshot record');
  return value as Record<string, unknown>;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid Conveyor snapshot integer');
  return value;
}
export function validateConveyor(state: unknown, ctx?: BehaviourSnapshotContext): void {
  const saved = record(state);
  if (typeof saved.partAtSensor !== 'boolean') throw new Error('Invalid Conveyor sensor');
  integer(saved.partCount);
  validateTransitState(saved.blocked, saved.transit, 'Conveyor', ctx);
  validateLane(saved);
}
export function restoreConveyor(self: ConveyorSelf, state: unknown): void {
  validateConveyor(state);
  const saved = record(state);
  if (!Array.isArray(saved.blocked) || !Array.isArray(saved.transit)) throw new Error('Invalid Conveyor snapshot arrays');
  if (typeof saved.partAtSensor !== 'boolean') throw new Error('Invalid Conveyor sensor');
  const partCount = integer(saved.partCount);
  const resolve = (value: unknown) => {
    const ref = record(record(value).muRef);
    const id = integer(ref.id), gen = integer(ref.gen);
    const mu = self.mus.find(mu => mu.id === id && mu.generation === gen);
    if (!mu) throw new Error(`Unknown Conveyor MU ${id}:${gen}`);
    return mu;
  };
  // Validate and resolve everything before replacing either live queue.
  const blocked = saved.blocked.map(resolve);
  // The handle is bookkeeping only; membership is state. New events carry their own IDs.
  // Restore uses the sentinel handle -1.
  const transit = saved.transit.map(value => [resolve(value).id, -1] as const);
  const lane = Array.isArray(saved.lane)
    ? saved.lane.map(value => {
      const leg = record(value);
      return { mu: resolve(leg), from: finite(leg.from), t0: finite(leg.t0), to: finite(leg.to) };
    })
    : [];
  self.local.partAtSensor = saved.partAtSensor;
  self.local.partCount = partCount;
  self.local.blockedMUs = blocked;
  self.local.transitMUs = new Map(transit);
  self.local.lane = lane;
}
