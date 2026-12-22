// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SimEventFacade } from '../../core/sim-event-facade';
import type { MuArrival, MuIdentity, MuSpawn } from '../../core/sim-mu-lifecycle';
import type { PreparationEntry, SimRunPreparation } from '../../core/sim-run-preparation';
import type { RunPreparationRegistry } from '../../core/rv-run-preparation-registry';
import {
  RunReleasedSignal, endSilently, guardCycleParticipant, guardEventParticipant, guardResetHook, guardSnapshotGate,
  guardSnapshotProvider, refuseReleased, releaseNothing, releasedOutcome, absorbReleased, type ReleasedOutcome,
  guardMuListener,
} from './rv-des-run-guard';
import { clearIncompleteRunProblem } from './rv-des-run-completeness';
export { preparationRegistry } from '../../core/rv-run-preparation-registry';
export { absorbReleased, refuseReleased, rethrowReleased, isRunReleased, endSilently } from './rv-des-run-guard';

type Release = { scope: Scope; live: boolean; fn: () => void };
type Scope = { owner: string; closed: boolean; released: boolean; entry: PreparationEntry; generation: ReleaseGeneration };

/** Identity retained by in-flight binds even after their run ends. */
export interface ReleaseGeneration { released: boolean; sweeps: Array<() => void> }

/** Runner-local state; neither subscriptions nor scopes live on the registry. */
export interface DesRunPreparationState {
  /** Scopes and missing owners for this runner's current run. */
  run?: DesRunPreparation;
  /** Remove only this runner's late-owner subscription. */
  offAdded?: () => void;
}

/**
 * Keep scope teardown outside the outermost synchronous runner operation. `released` decides how
 * this entry ends when it is the outermost one and a guarded callback released the run (see
 * `rv-des-run-guard.ts`): a string names the entry for the descriptive error (the default for
 * entries with a result), a function returns the entry's result (`endSilently` for void entries).
 */
export function runPreparationOperation<T>(state: DesRunPreparationState, fn: () => T, released?: ReleasedOutcome<T>): T {
  return state.run ? state.run.operation(fn, released) : fn();
}

/** Enter only the outermost synchronous section, with no hot-path allocation. */
export function beginPreparationOperation(state: DesRunPreparationState): DesRunPreparation | undefined {
  const preparation = state.run;
  if (!preparation || preparation.operationDepthActive) return undefined;
  preparation.enter();
  return preparation;
}

/**
 * N9: an outer operation boundary for public readers that can reach user resolvers
 * (`readComponentField` -> registered `ParamFieldResolver`). Wrapped once; without a prepared
 * run it only forwards the call. Not for per-event hot paths (the rest array allocates).
 */
export function preparationGuard<A extends unknown[], T>(state: DesRunPreparationState, fn: (...args: A) => T): (...args: A) => T {
  return (...args) => {
    const preparation = beginPreparationOperation(state);
    try { return fn(...args); }
    // A reader returns a value: never one taken from a released run.
    catch (error) { return refuseReleased(preparation, error, 'a property read'); }
    finally { preparation?.leave(); }
  };
}

/** Install once for external callbacks; nested dispatches reuse the outer operation. */
export function preparationCallback<T>(state: DesRunPreparationState, fn: () => T): () => T;
export function preparationCallback<A, T>(state: DesRunPreparationState, fn: (arg: A) => T): (arg: A) => T;
export function preparationCallback<A, T>(state: DesRunPreparationState, fn: (arg: A) => T): (arg: A) => T {
  return arg => {
    const preparation = state.run;
    if (!preparation || preparation.operationDepthActive) return fn(arg);
    preparation.enter();
    try { return fn(arg); }
    // External callbacks end silently when a guarded callback released the run.
    catch (error) { return absorbReleased(preparation, error) as T; }
    finally { preparation.leave(); }
  };
}

/** Backend methods may start synchronously and continue through guarded host entries. */
export function preparationBackendMethod(state: DesRunPreparationState, receiver: unknown,
  method: (...args: never[]) => unknown): (...args: unknown[]) => unknown {
  return (...args) => runPreparationOperation(state, () => Reflect.apply(method, receiver, args));
}

/** Sweep only a prepared ID whose controller registration has already gone. */
export function sweepPreparedEvent(controller: import('./rv-des-settle').SettleController, id: string): void {
  const run = controller.run;
  const due = run.dues.get(id);
  if (due) controller.manager.cancelEvent(due.handle);
  run.dues.delete(id);
  run.image.delete(id);
  run.batches.delete(id);
  run.dirty = run.dirty.filter(candidate => candidate !== id);
  if (!run.dirty.length && ![...run.batches.values()].some(queue => queue.length) && run.handle >= 0) {
    controller.manager.cancelEvent(run.handle);
    run.handle = -1;
  }
}

/** Bind late owners and prepare a fresh run, preserving the path without owners. */
export function startRunPreparation(state: DesRunPreparationState, registry: RunPreparationRegistry | undefined,
  events: SimEventFacade, body: () => void): void {
  state.offAdded?.();
  state.offAdded = registry?.onAdded(id => {
    const preparation = state.run ??= new DesRunPreparation(registry);
    preparation.exclude(id);
  });
  if (!registry?.size && !state.run) {
    body();
    return;
  }
  state.run ??= new DesRunPreparation(registry);
  const preparation = state.run;
  // Outermost only when no runner entry is active: a start ends silently, its replacement run stands.
  preparation.operation(() => preparation.start(registry, events, body), endSilently);
}

function synchronous(result: unknown, owner: string): void {
  if (result && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw new Error(`Run preparation ${owner} must be synchronous; returned a thenable`);
  }
}

/** Loaded with DES. Code readiness and run completeness have separate lifetimes. */
export class DesRunPreparation {
  private busy = false;
  private active = false;
  private releases: Release[] = [];
  private scopes: Scope[] = [];
  private missing = new Set<string>();
  private completeWaiters: Array<() => void> = [];
  private offRemoved?: () => void;
  private operationDepth = 0;
  private registrationPending = false;
  private pendingClose = new Set<Scope>();
  private generation: ReleaseGeneration = { released: false, sweeps: [] };
  private ownedEntries = new WeakMap<object, ReleaseGeneration>();

  /** Bind the shared reentry guard even before this runner's first preparation. */
  constructor(private registry?: RunPreparationRegistry) {}

  /** Record registrations made through a scope, including their delayed binds. */
  track(entry: object): void {
    if (!this.registrationPending) return;
    this.registrationPending = false;
    this.ownedEntries.set(entry, this.generation);
  }

  /** Only scope registrations receive preparation-specific rollback. */
  owns(entry: object): boolean { return this.ownedEntries.has(entry); }

  /** Drop registration identity once its runner release has completed. */
  forget(entry: object): void { this.ownedEntries.delete(entry); }

  /** Capture a bind's run identity before invoking any participant callback. */
  bindingGeneration(entry: object): ReleaseGeneration | undefined { return this.ownedEntries.get(entry); }

  /** Keep a final sweep even when an individual scope already released its handle. */
  retainSweep(generation: ReleaseGeneration, sweep: () => void): void {
    if (generation.released) sweep();
    else generation.sweeps.push(sweep);
  }

  /** Hot entries use these directly, without allocating a callback per tick. */
  get operationDepthActive(): boolean { return this.operationDepth !== 0; }
  enter(): void { this.operationDepth++; }
  leave(): void {
    if (--this.operationDepth !== 0) return;
    this.operationDepth++;
    try {
      while (this.pendingClose.size) {
        const scopes = [...this.pendingClose];
        this.pendingClose.clear();
        for (const scope of scopes) {
          if (scope.generation === this.generation && !scope.generation.released) this.finishClose(scope);
        }
      }
    } finally { this.operationDepth--; }
  }

  /**
   * Nested callbacks share the outer entry; never count individual events. Only this outermost
   * level absorbs a `RunReleasedSignal`, ending the entry as `released` says (default: a
   * descriptive error); every nested level lets it unwind.
   */
  operation<T>(fn: () => T, released?: ReleasedOutcome<T>): T {
    if (this.operationDepth) return fn();
    this.enter();
    try { return fn(); }
    catch (error) { return releasedOutcome(error, released); }
    finally { this.leave(); }
  }

  private scopedOperation<T>(fn: () => T, registration = false, released?: ReleasedOutcome<T>): T {
    return this.operation(() => {
      const previous = this.registrationPending;
      this.registrationPending = registration;
      try { return fn(); }
      finally { this.registrationPending = previous; }
    }, released);
  }

  /** Missing owners remain recorded until the next fresh run, without gating progress. */
  get incompleteOwners(): readonly string[] { return [...this.missing].sort(); }

  /** Await a fresh complete run; this promise is never a progress barrier. */
  whenComplete(): Promise<void> {
    return this.missing.size ? new Promise(resolve => this.completeWaiters.push(resolve)) : Promise.resolve();
  }

  private clearIncomplete(): void {
    this.missing.clear();
    clearIncompleteRunProblem();
    for (const resolve of this.completeWaiters.splice(0)) resolve();
  }

  /** Reject direct runner reentry before any teardown. */
  assertIdle(): void {
    this.registry?.assertIdle();
    if (this.busy) throw new Error('Reset, rebind or mode switch during run preparation is not allowed');
  }

  /** Record an owner whose resources are absent from this run. */
  exclude(owner: string): void { this.missing.add(owner); }

  /** A late action failure releases resources without changing the committed mode. */
  fail(): void {
    for (const scope of this.scopes) this.missing.add(scope.owner);
    this.release();
  }

  private releaseOne(resource: Release): void {
    if (!resource.live) return;
    resource.live = false;
    const release = resource.fn;
    resource.fn = () => {};
    try { release(); }
    catch (error) { console.error(`[DES preparation] release ${resource.scope.owner} failed:`, error); }
  }

  private close(scope: Scope): void {
    scope.closed = true;
    if (scope.generation.released) return;
    if (this.operationDepth) {
      this.pendingClose.add(scope);
      return;
    }
    this.finishClose(scope);
  }

  private finishClose(scope: Scope): void {
    if (scope.released) return;
    scope.released = true;
    const resources = this.releases.filter(resource => resource.scope === scope);
    this.releases = this.releases.filter(resource => resource.scope !== scope);
    this.scopes = this.scopes.filter(candidate => candidate !== scope);
    for (let i = resources.length - 1; i >= 0; i--) this.releaseOne(resources[i]);
  }

  /** Whole-run release is immediate, including inside an existing operation. */
  release(): void {
    this.active = false;
    this.offRemoved?.();
    this.offRemoved = undefined;
    const generation = this.generation;
    generation.released = true;
    const releases = this.releases, scopes = this.scopes, sweeps = generation.sweeps;
    this.releases = [];
    this.scopes = [];
    generation.sweeps = [];
    for (const scope of scopes) { scope.closed = true; scope.released = true; }
    for (const scope of this.pendingClose) if (scope.generation === generation) this.pendingClose.delete(scope);
    for (let i = releases.length - 1; i >= 0; i--) this.releaseOne(releases[i]);
    // A callback may have replanned work after an earlier individual scope close.
    for (const sweep of sweeps) {
      try { sweep(); }
      catch (error) { console.error('[DES preparation] run sweep failed:', error); }
    }
  }

  /** Remove only this runner's subscription and resources. */
  dispose(): void {
    this.assertIdle();
    this.release();
    this.clearIncomplete();
  }

  /** Prepare ready owners, then reset, neutralize and replay before the existing start body. */
  start(registry: RunPreparationRegistry | undefined, events: SimEventFacade, body: () => void): void {
    this.assertIdle();
    this.release();
    this.generation = { released: false, sweeps: [] };
    this.registry = registry;
    this.clearIncomplete();
    this.active = true;
    this.busy = true;
    this.offRemoved = registry?.onRemoved((owner, entry) => this.operation(() => {
      for (const scope of this.scopes) {
        if (scope.entry !== entry) continue;
        if (this.active) this.exclude(owner);
        this.close(scope);
      }
    }));
    const leavePreparation = registry?.beginPreparation();
    const phases: Array<Array<() => void>> = [[], [], []];
    try {
      const entries = (registry?.snapshot() ?? []).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      for (const [owner, entry] of entries) {
        if (registry?.get(owner) !== entry) continue;
        if (!entry.ready) {
          this.exclude(owner);
          continue;
        }
        const scope: Scope = { owner, closed: false, released: false, entry, generation: this.generation };
        this.scopes.push(scope);
        const open = (): void => {
          if (scope.closed) throw new Error(`Run preparation scope ${owner} is closed`);
        };
        const adopt = (fn: () => void, inFlight = false): (() => void) => {
          const resource: Release = { scope, live: true, fn };
          if (scope.generation.released || scope.released || scope.closed && !inFlight) {
            this.releaseOne(resource);
            if (!inFlight) open();
            return () => {};
          }
          this.releases.push(resource);
          return () => this.releaseOne(resource);
        };
        const own = (fn: () => void): (() => void) => adopt(fn);
        const phase = (index: number, fn: () => void): void => {
          open();
          if (!this.busy) throw new Error(`Run preparation phases for ${owner} are closed`);
          phases[index].push(() => {
            if (scope.closed || registry?.get(owner) !== entry) return;
            this.operation(() => synchronous(fn(), owner));
          });
        };
        const run: SimRunPreparation = {
          events: scopedEvents(events, open, fn => adopt(fn, true),
            (fn, registration, released) => this.scopedOperation(fn, registration, released), owner, scope.generation, () => scope.closed),
          own,
          resetState: fn => phase(0, fn),
          neutralizeFeedback: fn => phase(1, fn),
          replayInputs: fn => phase(2, fn),
        };
        this.operation(() => synchronous(entry.hook.prepare(run), owner));
      }
      for (const phase of phases) {
        for (const callback of phase) callback();
      }
      this.busy = false;
      leavePreparation?.();
      body();
    } catch (error) {
      // A guarded callback released this run: scopes and releases now belong to the replacement.
      if (error instanceof RunReleasedSignal) throw error;
      for (const scope of this.scopes) this.exclude(scope.owner);
      this.release();
      throw error;
    } finally {
      for (const phase of phases) phase.length = 0;
      this.busy = false;
      leavePreparation?.();
    }
  }
}

/**
 * Explicit facade: registrations belong to this scope, including partial setup. Every user
 * callback registered here is wrapped by the run guard of `owner`'s run (`generation`); a facade
 * entry that is the outermost operation ends as its kind says when that run is released:
 * registrations return a no-op handle, reorder/refresh/wake/hold end silently, the readers throw.
 */
function scopedEvents(events: SimEventFacade, open: () => void, own: (release: () => void) => () => void,
  operation: <T>(fn: () => T, registration?: boolean, released?: ReleasedOutcome<T>) => T,
  owner: string, generation: ReleaseGeneration, scopeClosed: () => boolean): SimEventFacade {
  const call = <T>(fn: () => T, registration = false, released?: ReleasedOutcome<T>): T => {
    open();
    return operation(fn, registration, released);
  };
  const participantIds = new Set<string>();
  const requireParticipant = (id: string): void => {
    if (!participantIds.has(id)) throw new Error(`unknown event participant '${id}'`);
  };
  let closed = false;
  const scopeEnded = new Promise<void>(resolve => {
    own(() => {
      closed = true;
      resolve();
    });
  });
  const untilScopeEnds = (until: Promise<unknown>): Promise<void> =>
    Promise.race([until, scopeEnded]).then(() => undefined);
  return {
    get now() { return call(() => events.now); },
    get cycleTime() { return call(() => events.cycleTime); },
    get incompleteRunOwners() { return call(() => events.incompleteRunOwners); },
    isEventDriven: () => call(() => events.isEventDriven()),
    registerRandomStream: events.registerRandomStream
      ? (id, purpose) => call(() => {
        const handle = events.registerRandomStream!(id, purpose);
        return { stream: handle.stream, release: own(handle.release) };
      }, true) : undefined,
    onMuSpawned: events.onMuSpawned
      ? (id, cb) => call(() => own(events.onMuSpawned!(id,
        guardMuListener<MuSpawn>(event => { if (!scopeClosed()) cb(event); }, 'onMuSpawned', owner, generation))), true, releaseNothing) : undefined,
    onMuRetired: events.onMuRetired
      ? (id, cb) => call(() => own(events.onMuRetired!(id,
        guardMuListener<MuIdentity>(event => { if (!scopeClosed()) cb(event); }, 'onMuRetired', owner, generation))), true, releaseNothing) : undefined,
    onMuArrived: events.onMuArrived
      ? (id, cb) => call(() => own(events.onMuArrived!(id,
        guardMuListener<MuArrival>(event => { if (!scopeClosed()) cb(event); }, 'onMuArrived', owner, generation))), true, releaseNothing) : undefined,
    onMuDeparted: events.onMuDeparted
      ? (id, cb) => call(() => own(events.onMuDeparted!(id,
        guardMuListener<MuArrival>(event => { if (!scopeClosed()) cb(event); }, 'onMuDeparted', owner, generation))), true, releaseNothing) : undefined,
    componentKeyFor: events.componentKeyFor ? node => call(() => events.componentKeyFor!(node)) : undefined,
    arrivalComponentKeyFor: events.arrivalComponentKeyFor ? node => call(() => events.arrivalComponentKeyFor!(node)) : undefined,
    registerEventParticipant: (id, order, p) => call(() => {
      const release = events.registerEventParticipant(id, order, guardEventParticipant(p, owner, generation));
      participantIds.add(id);
      return own(() => {
        participantIds.delete(id);
        release();
      });
    }, true, releaseNothing),
    registerCycleParticipant: (id, order, p) => call(() => own(events.registerCycleParticipant(id, order,
      guardCycleParticipant(p, owner, generation))), true, releaseNothing),
    registerSnapshotProvider: (id, p) => call(() => own(events.registerSnapshotProvider(id,
      guardSnapshotProvider(p, owner, generation))), true, releaseNothing),
    registerResetHook: (id, fn) => {
      const hook = guardResetHook(fn, owner, generation);
      return call(() => own(events.registerResetHook(id, () => {
        if (closed) return;
        const pending = hook();
        return pending ? untilScopeEnds(pending) : undefined;
      })), false, releaseNothing);
    },
    registerSnapshotGate: events.registerSnapshotGate
      ? (id, gate) => {
        const guarded = guardSnapshotGate(gate, owner, generation);
        return call(() => own(events.registerSnapshotGate!(id, {
          check: () => closed ? null : guarded.check(),
          whenClear: () => closed ? Promise.resolve() : untilScopeEnds(guarded.whenClear()),
        })), false, releaseNothing);
      } : undefined,
    reorderEventParticipant: events.reorderEventParticipant
      ? (id, order) => call(() => events.reorderEventParticipant!(id, order), false, endSilently) : undefined,
    refreshEventParticipant: events.refreshEventParticipant
      ? (id, p) => call(() => events.refreshEventParticipant!(id, guardEventParticipant(p, owner, generation)),
        false, endSilently) : undefined,
    queuedBatches: events.queuedBatches ? id => call(() => {
      requireParticipant(id);
      return events.queuedBatches!(id);
    }) : undefined,
    appliedBatch: events.appliedBatch ? id => call(() => {
      requireParticipant(id);
      return events.appliedBatch!(id);
    }) : undefined,
    wake: id => call(() => events.wake(id), false, endSilently),
    holdProgress: events.holdProgress
      ? until => call(() => events.holdProgress!(untilScopeEnds(until)), false, endSilently) : undefined,
  };
}
