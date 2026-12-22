// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Shared wait core for `sim.waitFor`, `sim.waitTime` and the future test runner.
 * Waits are event driven, never poll, and accept an optional AbortSignal.
 * Every ending releases the timer, abort listener, viewer events and store
 * subscription.
 *
 * Reasons: `met | timeout | model-changed | sim-reset | signal-missing | aborted`.
 */

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import type { RVViewer } from '../rv-viewer';

export const WAIT_DEFAULT_SEC = 20;
export const WAIT_MAX_SEC = 60;
/** Numeric comparisons tolerate this much (floats from a PLC never hit exact values). */
export const WAIT_TOLERANCE = 1e-6;

export const WAIT_OPS = ['==', '!=', '>', '>=', '<', '<='] as const;
export type WaitOp = typeof WAIT_OPS[number];

export interface SimWaitForArgs {
  signal: string;
  op?: WaitOp;
  value: SignalValue;
  timeoutSec?: number;
}

export type WaitReason = 'met' | 'timeout' | 'model-changed' | 'sim-reset' | 'signal-missing' | 'aborted';

export interface SimWaitForResult {
  met: boolean;
  value: SignalValue | null;
  simTime: number;
  waitedMs: number;
  reason: WaitReason;
  /** The effective timeout (after the 60 s cap). */
  timeoutSec: number;
}

/** True when `actual op expected` holds; booleans compare as 0/1 numerically. */
export function conditionHolds(actual: SignalValue, op: WaitOp, expected: SignalValue): boolean {
  if (typeof actual === 'string' || typeof expected === 'string') return false;
  const a = typeof actual === 'boolean' ? (actual ? 1 : 0) : actual;
  const e = typeof expected === 'boolean' ? (expected ? 1 : 0) : expected;
  switch (op) {
    case '==': return Math.abs(a - e) <= WAIT_TOLERANCE;
    case '!=': return Math.abs(a - e) > WAIT_TOLERANCE;
    case '>': return a > e + WAIT_TOLERANCE;
    case '>=': return a >= e - WAIT_TOLERANCE;
    case '<': return a < e - WAIT_TOLERANCE;
    case '<=': return a <= e + WAIT_TOLERANCE;
  }
}

/** Accepts `true`/`false`/numbers and their string spellings (an MCP client may send either). */
export function coerceValue(v: unknown): SignalValue | null {
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
    const n = Number(s);
    if (s !== '' && Number.isFinite(n)) return n;
  }
  return null;
}

/** Read the viewer clock without loading a simulation implementation. */
export function readSimTime(viewer: RVViewer): number {
  const t = viewer.simTime;
  return typeof t === 'number' && Number.isFinite(t) ? t : 0;
}

/** Own all resources until one ending wins, including synchronous cancellation. */
export function waitUntil<T = WaitReason>(
  viewer: RVViewer, timeoutSec: number, signal: AbortSignal | undefined,
  subscribe: (finish: (reason: WaitReason) => void, add: (off: () => void) => void) => void,
  answer: (reason: WaitReason) => T = (reason) => reason as T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const offs: (() => void)[] = [];
    let done = false;
    const release = (off: () => void) => { try { off(); } catch { /* already released */ } };
    const add = (off: () => void) => { if (done) release(off); else offs.push(off); };
    const complete = (outcome: { reason: WaitReason } | { error: unknown }) => {
      if (done) return;
      done = true;
      for (const off of offs) release(off);
      offs.length = 0;
      if ('error' in outcome) { reject(outcome.error); return; }
      try { resolve(answer(outcome.reason)); } catch (error) { reject(error); }
    };
    const finish = (reason: WaitReason) => complete({ reason });
    try {
      if (signal?.aborted) { finish('aborted'); return; }
      const timer = setTimeout(() => finish('timeout'), timeoutSec * 1000);
      add(() => clearTimeout(timer));
      const abort = () => finish('aborted');
      signal?.addEventListener('abort', abort, { once: true });
      add(() => signal?.removeEventListener('abort', abort));
      const on = (viewer as unknown as EventSource).on;
      if (typeof on === 'function') {
        for (const [event, reason] of [['model-cleared', 'model-changed'], ['model-loaded', 'model-changed'], ['simulation-reset', 'sim-reset']] as const) {
          if (done) break;
          const off = on.call(viewer, event, () => finish(reason));
          if (typeof off === 'function') add(off);
        }
      }
      if (signal?.aborted) finish('aborted');
      if (!done) subscribe(finish, add);
    } catch (error) { complete({ error }); }
  });
}

type EventSource = { on?: (event: string, cb: () => void) => (() => void) | void };

/** Waits on the store's change events; never polls. Exported for tests. */
export function waitForSignal(viewer: RVViewer, args: SimWaitForArgs, options?: { signal?: AbortSignal }): Promise<SimWaitForResult> {
  const store = viewer.signalStore;
  const op: WaitOp = args.op ?? '==';
  const expected = coerceValue(args.value)!;
  const timeoutSec = Math.min(WAIT_MAX_SEC, typeof args.timeoutSec === 'number' ? args.timeoutSec : WAIT_DEFAULT_SEC);
  const name = args.signal.trim();
  const t0 = Date.now();
  const answer = (reason: WaitReason, value: SignalValue | null): SimWaitForResult => ({
    met: reason === 'met', value, simTime: readSimTime(viewer), waitedMs: Date.now() - t0, reason, timeoutSec,
  });

  if (options?.signal?.aborted) return Promise.resolve(answer('aborted', store?.get(name) ?? null));
  const current = store?.get(name);
  if (!store || current === undefined) return Promise.resolve(answer('signal-missing', null));
  if (conditionHolds(current, op, expected)) return Promise.resolve(answer('met', current));

  return waitUntil(viewer, timeoutSec, options?.signal, (finish, add) => {
    // A value written BY a reset (an earlier reset listener restoring a start
    // value) is not process progress: once a reset began during the wait, the
    // wait ends with `sim-reset`, never `met` — whatever the listener order.
    const host = viewer as unknown as { simulationResetInProgress?: boolean; simulationResetSeq?: number };
    const resetSeq0 = host.simulationResetSeq;
    const resetBegan = (): boolean => host.simulationResetInProgress === true
      || (typeof resetSeq0 === 'number' && host.simulationResetSeq !== resetSeq0);
    add(store.subscribe(name, (value) => {
      if (resetBegan()) { finish('sim-reset'); return; }
      if (conditionHolds(value, op, expected)) finish('met');
    }));
  }, (reason) => answer(reason, store.get(name) ?? null));
}

