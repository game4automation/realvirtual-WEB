// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2464 4a, piece 1 (S1-E4): one structural run guard around every user callback of a
 * PREPARED participant (registered through the scoped facade of a run preparation).
 *
 * The problem class: a user callback releases the run it was registered in (e.g. it calls
 * `runner.reset()`), a replacement run starts synchronously, and the CALLER of the callback then
 * keeps working on structures that now belong to the replacement run (review finding N11 was the
 * seventh instance). Patching each caller does not converge. Instead each guarded callback checks,
 * on EVERY exit of the user function (a normal return AND a throw, review 8 finding 1), whether its
 * run is still live; if not it throws {@link RunReleasedSignal}, so every caller stops. A callback
 * that released its run and then threw an ordinary error would otherwise hand that error to a
 * failure path (e.g. `step` -> `_actionFailed` -> `fail()`) that acts on the replacement run; the
 * original error travels as the signal's `cause`. A throw while the run is still live is rethrown
 * unchanged. Only the OUTERMOST runner operation (where the
 * operation depth goes from 0 to 1) absorbs the signal and decides the entry's outcome:
 * - entries without a result (tick, step, fast-forward slices, refresh, wake, callbacks) end silently;
 * - registrations through the facade return a no-op release handle (never `undefined`);
 * - entries with a result (snapshot, restore, fingerprint, statistics ...) throw a descriptive
 *   ordinary `Error` instead of returning a result taken from the released run.
 *
 * Unprepared registrations are never wrapped: that path stays call for call as on origin/main.
 * Each wrapper is built once at registration; a guarded call allocates nothing.
 */

import type { CycleParticipant, EventParticipant, SignalValue, SnapshotGate } from '../../core/sim-event-facade';
import type { SnapshotProvider } from '../../core/sdk/rv-snapshot-contract-types';

/** The run a guarded callback was registered in; structurally the preparation's `ReleaseGeneration`. */
export interface GuardedRun { readonly released: boolean }

/**
 * Thrown by a guarded callback whose run was released while the callback ran. It is a control
 * signal, not a failure of the owner: it unwinds every caller up to the outermost runner operation,
 * which ends the entry according to its semantics. The replacement run is not touched.
 */
export class RunReleasedSignal extends Error {
  /**
   * @param owner the run-preparation owner whose callback released its run
   * @param callback the callback that was running (`readSet`, `settle`, `step`, `check` ...)
   * @param generation the released run identity the callback was registered in
   * @param cause the error the callback threw after releasing its run (absent after a normal return)
   */
  constructor(readonly owner: string, readonly callback: string, readonly generation: GuardedRun, cause?: unknown) {
    super(`DES run preparation '${owner}': its ${callback} callback released the run it was registered in; `
      + 'the calling operation stops here so it cannot continue on the replacement run',
      cause === undefined ? undefined : { cause });
    this.name = 'RunReleasedSignal';
  }
}

/** True for the guard's control signal (inner catch sites use it to let the signal pass). */
export function isRunReleased(error: unknown): error is RunReleasedSignal {
  return error instanceof RunReleasedSignal;
}

/** Inner catch sites that convert or swallow errors must let the signal pass unchanged. */
export function rethrowReleased(error: unknown): void {
  if (error instanceof RunReleasedSignal) throw error;
}

/** The descriptive error an entry with a result throws instead of a result from the released run. */
export function releasedError(signal: RunReleasedSignal, entry: string): Error {
  return new Error(`DES run was released during ${entry} by '${signal.owner}' (its ${signal.callback} callback); `
    + 'operation aborted, the replacement run is untouched');
}

/**
 * Outermost entry WITHOUT a result: the signal ends it silently. `preparation` is the value the
 * entry got from `beginPreparationOperation`; `undefined` means an inner level, so the signal
 * (like every other error) is rethrown for the outer boundary to catch.
 */
export function absorbReleased(preparation: object | undefined, error: unknown): undefined {
  if (preparation === undefined || !(error instanceof RunReleasedSignal)) throw error;
  return undefined;
}

/** Outermost entry WITH a result: throw {@link releasedError} instead of returning one. Inner levels rethrow. */
export function refuseReleased(preparation: object | undefined, error: unknown, entry: string): never {
  if (preparation === undefined || !(error instanceof RunReleasedSignal)) throw error;
  throw releasedError(error, entry);
}

/**
 * How an outermost `operation` ends on the signal: a string names the entry for
 * {@link releasedError}; a function returns the entry's result (e.g. a no-op release handle).
 */
export type ReleasedOutcome<T> = string | ((signal: RunReleasedSignal) => T);

/** Apply an outcome at the outermost boundary; anything but the signal is rethrown unchanged. */
export function releasedOutcome<T>(error: unknown, outcome: ReleasedOutcome<T> | undefined): T {
  if (!(error instanceof RunReleasedSignal)) throw error;
  if (typeof outcome === 'function') return outcome(error);
  throw releasedError(error, outcome ?? 'a DES operation');
}

/** Outcome of void entries: end silently. Shared, so passing it allocates nothing. */
export const endSilently = (): undefined => undefined;

/** Outcome of facade registrations: the released run owns nothing any more, so the handle does nothing. */
export const NOOP_RELEASE = (): void => {};
export const releaseNothing = (): (() => void) => NOOP_RELEASE;

let guardsEnabled = true;
const originals = new WeakMap<object, object>();

/**
 * Test access only (the counter-check of the guard test): with `false`, registrations made from
 * then on are NOT wrapped, which reproduces the unguarded behaviour. Never used by product code.
 */
export function setRunGuardEnabledForTests(enabled: boolean): void { guardsEnabled = enabled; }

/** The participant/provider/gate/hook a guard wraps (identity checks in tests and diagnostics). */
export function guardedOriginal<T extends object>(value: T): T {
  return (originals.get(value) as T | undefined) ?? value;
}

/**
 * The throw exit of a guarded callback (review 8 finding 1): a callback whose run was released
 * meanwhile turns into {@link RunReleasedSignal} carrying the original error as `cause`; otherwise
 * (run still live, or the error already is the signal of a nested guard) the error is rethrown
 * unchanged. Called only on the throw path, so the normal path still allocates nothing.
 */
function thrownBy(error: unknown, owner: string, callback: string, run: GuardedRun): never {
  if (!run.released || error instanceof RunReleasedSignal) throw error;
  throw new RunReleasedSignal(owner, callback, run, error);
}

function remember<T extends object>(wrapper: T, original: object): T {
  originals.set(wrapper, original);
  return wrapper;
}

/** Lifecycle callbacks share the structural guard, including their throw exit. */
export function guardMuListener<T>(fn: (event: T) => void, callback: string, owner: string, run: GuardedRun): (event: T) => void {
  if (!guardsEnabled) return fn;
  return remember((event: T) => {
    try { fn(event); } catch (error) { thrownBy(error, owner, callback, run); }
    if (run.released) throw new RunReleasedSignal(owner, callback, run);
  }, fn);
}

/**
 * Review 9 finding 1: an optional member is read ONCE, here at registration, inside the guard -
 * never again at call time. A getter on the participant is user code: read outside `try` (the old
 * `if (p.holdsRun)` presence test and the call-time `p.holdsRun?.()` re-read) it could reset and
 * then throw an ordinary error past the guard, which a failure path (`step` -> `_actionFailed`)
 * then applied to the replacement run. The read result decides both the wrapper's presence (so
 * the settle's/cycle's `p.holdsRun?.()` on the wrapper mirrors the participant) and the function
 * the wrapper calls (with the participant as `this`). The registration is itself an operation, so
 * a read that releases the run throws {@link RunReleasedSignal} and the facade ends it per its
 * kind (no-op handle / silent refresh). Reading once is safe: every participant in the Core and
 * the Private repo declares these members as plain properties of an object literal and never
 * adds, removes or swaps them after registration.
 */
function readMembersOnce<T>(read: () => T, members: string, owner: string, run: GuardedRun): T {
  let value: T;
  try { value = read(); } catch (e) { return thrownBy(e, owner, members, run); }
  if (run.released) throw new RunReleasedSignal(owner, members, run);
  return value;
}

/**
 * Event participant: `readSet`, `settle`, `dueTime` and the optional `onSettleOverflow`, `holdsRun`
 * and the `startPass` flag (a getter on the participant is user code too). Optional members are
 * only present on the wrapper when the participant has them, so `p.holdsRun?.()` keeps its meaning.
 * The optional functions are read once at registration ({@link readMembersOnce}); the required
 * ones are read at call time inside the guard's `try`. `startPass` stays a call-time getter: it is
 * a flag the start pass evaluates at each start (not a callback), and that read is already inside
 * the guard; only its presence test is taken at registration.
 * `readSet()` is materialised inside the guard because a lazy iterable would otherwise run user
 * code after the check; it is called on registration and refresh only, never per event.
 */
export function guardEventParticipant(p: EventParticipant, owner: string, run: GuardedRun): EventParticipant {
  if (!guardsEnabled) return p;
  // Review 10 finding 1: one guarded read per member, so the generation is checked right after
  // EACH getter - a getter that released the run ends the registration before the next getter
  // (user code) can run on the replacement run.
  const onSettleOverflow = readMembersOnce(() => p.onSettleOverflow, 'optional member (onSettleOverflow)', owner, run);
  const holdsRun = readMembersOnce(() => p.holdsRun, 'optional member (holdsRun)', owner, run);
  const hasStartPass = readMembersOnce(() => 'startPass' in p, 'optional member (startPass)', owner, run);
  const wrapped: EventParticipant = {
    readSet() {
      let reads: string[];
      try { reads = Array.from(p.readSet()); } catch (e) { return thrownBy(e, owner, 'readSet', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'readSet', run);
      return reads;
    },
    settle(t: number, image: ReadonlyMap<string, SignalValue>) {
      let changed: boolean;
      try { changed = p.settle(t, image); } catch (e) { return thrownBy(e, owner, 'settle', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'settle', run);
      return changed;
    },
    dueTime(now: number) {
      let t: ReturnType<EventParticipant['dueTime']>;
      try { t = p.dueTime(now); } catch (e) { return thrownBy(e, owner, 'dueTime', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'dueTime', run);
      return t;
    },
  };
  if (onSettleOverflow) wrapped.onSettleOverflow = (message: string) => {
    try { onSettleOverflow.call(p, message); } catch (e) { thrownBy(e, owner, 'onSettleOverflow', run); }
    if (run.released) throw new RunReleasedSignal(owner, 'onSettleOverflow', run);
  };
  if (holdsRun) wrapped.holdsRun = () => {
    let holds: boolean;
    try { holds = holdsRun.call(p) === true; } catch (e) { return thrownBy(e, owner, 'holdsRun', run); }
    if (run.released) throw new RunReleasedSignal(owner, 'holdsRun', run);
    return holds;
  };
  if (hasStartPass) Object.defineProperty(wrapped, 'startPass', {
    enumerable: true,
    get() {
      let startPass: boolean | undefined;
      try { startPass = (p as { readonly startPass?: boolean }).startPass; } catch (e) { return thrownBy(e, owner, 'startPass', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'startPass', run);
      return startPass;
    },
  });
  return remember(wrapped, p);
}

/** Cycle participant: `step`, `alive` and the optional `reset` (read once at registration, see {@link readMembersOnce}). */
export function guardCycleParticipant(p: CycleParticipant, owner: string, run: GuardedRun): CycleParticipant {
  if (!guardsEnabled) return p;
  const reset = readMembersOnce(() => p.reset, 'optional member (reset)', owner, run);
  const wrapped: CycleParticipant = {
    step(dt: number) {
      try { p.step(dt); } catch (e) { thrownBy(e, owner, 'step', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'step', run);
    },
    alive() {
      let alive: boolean;
      try { alive = p.alive(); } catch (e) { return thrownBy(e, owner, 'alive', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'alive', run);
      return alive;
    },
  };
  if (reset) wrapped.reset = () => {
    try { reset.call(p); } catch (e) { thrownBy(e, owner, 'reset', run); }
    if (run.released) throw new RunReleasedSignal(owner, 'reset', run);
  };
  return remember(wrapped, p);
}

/**
 * Snapshot provider: the provider function itself. The `Snapshottable` parts it returns are built
 * per capture or restore and run inside the snapshot transaction; they are not wrapped here.
 */
export function guardSnapshotProvider(provider: SnapshotProvider, owner: string, run: GuardedRun): SnapshotProvider {
  if (!guardsEnabled) return provider;
  return remember<SnapshotProvider>(ctx => {
    let parts: ReturnType<SnapshotProvider>;
    try { parts = provider(ctx); } catch (e) { return thrownBy(e, owner, 'snapshot provider', run); }
    if (run.released) throw new RunReleasedSignal(owner, 'snapshot provider', run);
    return parts;
  }, provider);
}

/** Snapshot gate: `check` and `whenClear` (only its synchronous part can release the run). */
export function guardSnapshotGate(gate: SnapshotGate, owner: string, run: GuardedRun): SnapshotGate {
  if (!guardsEnabled) return gate;
  return remember<SnapshotGate>({
    check() {
      let refusal: ReturnType<SnapshotGate['check']>;
      try { refusal = gate.check(); } catch (e) { return thrownBy(e, owner, 'check', run); }
      if (run.released) throw new RunReleasedSignal(owner, 'check', run);
      return refusal;
    },
    whenClear() {
      let clear: ReturnType<SnapshotGate['whenClear']>;
      try { clear = gate.whenClear(); } catch (e) { return thrownBy(e, owner, 'whenClear', run); }
      if (run.released) {
        void clear.catch(() => {});
        throw new RunReleasedSignal(owner, 'whenClear', run);
      }
      return clear;
    },
  }, gate);
}

/** Reset hook: its synchronous part (a returned promise is bounded by the scope's end elsewhere). */
export function guardResetHook(fn: () => void | Promise<void>, owner: string, run: GuardedRun): () => void | Promise<void> {
  if (!guardsEnabled) return fn;
  return remember(() => {
    let pending: void | Promise<void>;
    try { pending = fn(); } catch (e) { return thrownBy(e, owner, 'reset hook', run); }
    if (run.released) {
      if (pending) void Promise.resolve(pending).catch(() => {});
      throw new RunReleasedSignal(owner, 'reset hook', run);
    }
    return pending;
  }, fn);
}
