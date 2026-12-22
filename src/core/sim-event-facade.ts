// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SnapshotProvider } from './sdk/rv-snapshot-contract-types';

export const SETTLE_MAX_ROUNDS = 64;
export const SETTLE_MAX_BATCHES = 1024;
import type { SignalValue } from '../interfaces/base-industrial-interface';
export type { SignalValue } from '../interfaces/base-industrial-interface';

export interface EventParticipant {
  readSet(): Iterable<string>;
  /** Evaluate at t, reading only the process image; return whether own state changed. */
  settle(t: number, image: ReadonlyMap<string, SignalValue>): boolean;
  dueTime(now: number): number | null;
  onSettleOverflow?(message: string): void;
  holdsRun?(): boolean;
}

export interface CycleParticipant {
  step(dt: number): void;
  alive(): boolean;
  /** Called on simulation reset BEFORE registered component inputs are re-applied (signals contract rule 7). */
  reset?(): void;
}

export interface SimEventFacade {
  registerRandomStream?(owner: string, purpose: string): { stream: import('./rv-rng-distribution').RngStream; release(): void };
  onMuSpawned?: import('./sim-mu-lifecycle').SpawnListener;
  onMuRetired?: import('./sim-mu-lifecycle').RetireListener;
  onMuArrived?: import('./sim-mu-lifecycle').ArrivalListener;
  onMuDeparted?: import('./sim-mu-lifecycle').ArrivalListener;
  componentKeyFor?(node: import('three').Object3D): string | null;
  /** Component key, or null when its arrival point is 'none'. */
  arrivalComponentKeyFor?(node: import('three').Object3D): string | null;
  isEventDriven(): boolean;
  readonly now: number;
  readonly cycleTime: number;
  registerEventParticipant(id: string, order: number, p: EventParticipant): () => void;
  reorderEventParticipant?(id: string, order: number): void;
  refreshEventParticipant?(id: string, p: EventParticipant): void;
  queuedBatches?(id: string): number;
  appliedBatch?(id: string): boolean;
  wake(id: string): void;
  registerCycleParticipant(id: string, order: number, p: CycleParticipant): () => void;
  registerSnapshotProvider(id: string, provider: SnapshotProvider): () => void;
  registerResetHook(id: string, fn: () => void | Promise<void>): () => void;
  /** Keeps the simulation clock closed until `until` settles (an owner rebuilding its state at DES entry). */
  holdProgress?(until: Promise<unknown>): void;
  /** Refuses capture and synchronous restore while `check()` reports a transient owner state; async restores wait. */
  registerSnapshotGate?(id: string, gate: SnapshotGate): () => void;
}

export interface SnapshotGate {
  /** A refusal (snapshot problem code + detail) while the owner cannot be saved or loaded right now. */
  check(): { code: string; detail: string } | null;
  /** Settles once `check()` would pass again; never rejects. */
  whenClear(): Promise<void>;
}

const doubles = new Float64Array(1);
const bits = new BigInt64Array(doubles.buffer);

/** Next representable double toward positive infinity. */
export function nextUp(x: number): number {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === 0) return Number.MIN_VALUE;
  doubles[0] = x;
  bits[0] += x > 0 ? 1n : -1n;
  return doubles[0];
}

/** First representable seconds at or above ms/1000 satisfying the owner's due test. */
export function ceilEventTimeFor(ms: number, isDueAtMs: (ms: number) => boolean): number {
  if (!Number.isFinite(ms)) throw new Error('finite event deadline required');
  let t = ms / 1000;
  while (!isDueAtMs(t * 1000)) {
    const next = nextUp(t);
    if (!Number.isFinite(next)) throw new Error('event deadline cannot be reached');
    t = next;
  }
  return t;
}
