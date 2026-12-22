// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { runPreparationOperation, beginPreparationOperation, endSilently, refuseReleased, type DesRunPreparationState } from './rv-des-run-preparation';
import { NOOP_RELEASE } from './rv-des-run-guard';
import { installRunCompletenessGate } from './rv-des-run-completeness';
export { progressSnapshotGates } from './rv-des-run-completeness';
import type { EventParticipant, CycleParticipant, SimEventFacade, SnapshotGate } from '../../core/sim-event-facade';
import type { SettleController } from './rv-des-settle';
import type { SnapshotProvider } from '../../core/sdk/rv-snapshot-contract-types';
import type { CycleController } from './rv-des-cycle';

import type { DESManager } from './rv-des-manager';
import type { MaterialFlowDefinition } from '../../core/material-flow/define-material-flow';
import type { SelfScheduler, MU, DesHookName } from '../../core/material-flow/material-flow-self';
import type { TweenHandle } from '../../core/material-flow/tween-registry';
import { registerDesHooks, type HookDispatch, type HookEventData } from './des-hook-adapter';

type BoundOwner = { off?: () => void };

/**
 * A prepared bind rolls back partial controller state before propagating failure. A bind whose
 * user callback released its run is stopped by the run guard (`RunReleasedSignal`, thrown out of
 * the callback): it lands in the catch below like any failure, and `rollback` leaves an ID the
 * replacement run took alone, because a controller's `off` only removes its own entry.
 */
function bindOwner<T extends BoundOwner>(state: DesRunPreparationState, entry: T,
  bind: (registered?: (off: () => void, sweep?: () => void) => void) => (() => void) | undefined): void {
  let rollback: (() => void) | undefined;
  const preparation = state.run, generation = preparation?.bindingGeneration(entry);
  let sweep: (() => void) | undefined;
  const registered = generation ? (off: () => void, finalSweep?: () => void) => {
    rollback = off; sweep = finalSweep;
    if (!generation.released) entry.off = off;
    if (finalSweep) preparation!.retainSweep(generation, finalSweep);
  } : undefined;
  try {
    const off = bind(registered);
    if (generation?.released) { if (off) cleanup(off); if (sweep) cleanup(sweep); }
    else entry.off = off;
  }
  catch (error) {
    if (rollback) cleanup(rollback);
    if (generation?.released && sweep) cleanup(sweep);
    throw error;
  }
}

/** The runner reserves the ID before either readSet or dueTime can run. */
export function bindEventOwner(state: DesRunPreparationState, id: string,
  entry: BoundOwner & { order: number; p: EventParticipant }, settle: SettleController): void {
  bindOwner(state, entry, registered => settle.registerEventParticipant(id, entry.order, entry.p, registered));
}

/** Delayed and immediate cycle binds share the same prepared-only rollback. */
export function bindCycleOwner(state: DesRunPreparationState, id: string,
  entry: BoundOwner & { order: number; p: CycleParticipant }, cycle: CycleController | null): void {
  bindOwner(state, entry, registered => cycle?.registerCycleParticipant(id, entry.order, entry.p, registered));
}

function cleanup(fn: () => void): void {
  try { fn(); }
  catch (error) { console.error('[DES] registration rollback failed:', error); }
}

/** Scoped IDs stay reserved through callbacks; unscoped failures keep legacy state. */
export function registerOwner<T extends object>(state: DesRunPreparationState, owners: Map<string, T>, id: string, entry: T,
  setup: () => void, teardown: () => void = () => {}, keepFailed = false, unbind: () => void = () => {}): () => void {
  let handle: (() => void) | undefined;
  // Outermost registration whose setup reached a released run (an unscoped registration can sync a
  // prepared owner's callbacks): hand out the real release while this entry is still registered,
  // otherwise a no-op - never `undefined`. Without a preparation nothing is built.
  const released = state.run && ((): (() => void) => handle && owners.get(id) === entry ? handle : NOOP_RELEASE);
  return runPreparationOperation(state, () => {
    state.run?.track(entry);
    const scoped = state.run?.owns(entry) === true;
    if (scoped || keepFailed) owners.set(id, entry);
    let live = true;
    const release = handle = (): void => runPreparationOperation(state, () => {
      if (!live) return;
      if (owners.get(id) !== entry) return;
      if (!scoped) unbind();
      live = false;
      owners.delete(id);
      try { if (scoped) unbind(); }
      finally {
        try { teardown(); }
        finally { state.run?.forget(entry); }
      }
    }, endSilently);
    const generation = scoped ? state.run?.bindingGeneration(entry) : undefined;
    // Cover reservations whose facade handle has not returned to its scope yet.
    if (generation) state.run!.retainSweep(generation, release);
    try { setup(); }
    catch (error) {
      // Legacy cycle/provider failures retain their entries; an event fails before
      // it joins the runner map. Controller rollback belongs only to scoped entries.
      if (scoped) cleanup(release);
      throw error;
    }
    if (!scoped && !keepFailed) owners.set(id, entry);
    return release;
  }, released);
}

interface RunnerEventsHost {
  readonly instances: readonly import('./des-runner').RunnerInstance[];
  readonly eventOwners: Map<string, { order: number; p: EventParticipant; off?: () => void }>;
  readonly cycleOwners: Map<string, { order: number; p: CycleParticipant; off?: () => void }>;
  readonly resetHooks: Map<string, () => void | Promise<void>>;
  readonly snapshotGates: Map<string, SnapshotGate>;
  readonly pendingWakes: Set<string>;
  readonly settle: SettleController;
  readonly cycle: CycleController | null;
  readonly started: boolean;
  readonly cycleTime: number;
  readonly incompleteRunOwners: readonly string[];
  barrier: Promise<void> | null;
  syncCycleOwners(): void;
  registerSnapshotProvider(id: string, provider: SnapshotProvider): () => void;
}

/** Runner facade wiring lives with owner registration in the loaded DES module. */
export function runnerEvents(state: DesRunPreparationState, host: RunnerEventsHost): SimEventFacade & {
  refreshEventParticipant(id: string, p: EventParticipant): void;
} {
  const lifecycle = host.settle.manager.pluginLifecycle;
  const events: SimEventFacade & { refreshEventParticipant(id: string, p: EventParticipant): void } = {
    get incompleteRunOwners() { return host.incompleteRunOwners; },
    onMuSpawned: lifecycle.onMuSpawned,
    onMuRetired: lifecycle.onMuRetired,
    onMuArrived: lifecycle.onMuArrived,
    onMuDeparted: lifecycle.onMuDeparted,
    registerRandomStream: host.settle.manager.pluginStreams.registerRandomStream,
    componentKeyFor: node => lifecycle.componentKeyFor(node, host.instances),
    arrivalComponentKeyFor: node => lifecycle.arrivalComponentKeyFor(node, host.instances),
    isEventDriven: () => host.started,
    get now() { return host.settle.manager.currentTime; },
    get cycleTime() { return host.cycleTime; },
    registerEventParticipant: (id, order, p) => {
      if (!id || host.eventOwners.has(id)) throw new Error(`duplicate or empty event participant '${id}'`);
      const entry: { order: number; p: EventParticipant; off?: () => void } = { order, p };
      return registerOwner(state, host.eventOwners, id, entry, () => {
        if (host.started) bindEventOwner(state, id, entry, host.settle);
      }, () => { host.pendingWakes.delete(id); }, false, () => entry.off?.());
    },
    reorderEventParticipant: (id, order) => {
      const entry = host.eventOwners.get(id);
      if (!entry) throw new Error(`unknown event participant '${id}'`);
      entry.order = order;
      if (entry.off) host.settle.reorderEventParticipant(id, order);
    },
    refreshEventParticipant: (id, p) => runPreparationOperation(state, () => {
      const entry = host.eventOwners.get(id);
      if (!entry) throw new Error(`unknown event participant '${id}'`);
      if (entry.off) host.settle.refreshEventParticipant(id, p);
      entry.p = p;
    }, endSilently),
    queuedBatches: id => {
      if (!host.eventOwners.has(id)) throw new Error(`unknown event participant '${id}'`);
      return host.settle.queuedBatches(id);
    },
    appliedBatch: id => {
      if (!host.eventOwners.has(id)) throw new Error(`unknown event participant '${id}'`);
      return host.settle.appliedBatch(id);
    },
    wake: id => { if (host.started) host.settle.wake(id); else host.pendingWakes.add(id); },
    registerCycleParticipant: (id, order, p) => {
      if (!id || host.cycleOwners.has(id)) throw new Error(`duplicate or empty cycle participant '${id}'`);
      const entry: { order: number; p: CycleParticipant; off?: () => void } = { order, p };
      return registerOwner(state, host.cycleOwners, id, entry, () => {
        if (!host.started) return;
        bindCycleOwner(state, id, entry, host.cycle);
        // N13: only a prepared registration may skip the sync after its own alive() ended the run.
        if (host.started || state.run?.owns(entry) !== true) host.syncCycleOwners();
      }, () => {
        if (host.started) host.syncCycleOwners();
      }, true, () => entry.off?.());
    },
    registerSnapshotProvider: (id, provider) => host.registerSnapshotProvider(id, provider),
    registerResetHook: (id, fn) => {
      if (!id || host.resetHooks.has(id)) throw new Error(`duplicate or empty reset hook '${id}'`);
      host.resetHooks.set(id, fn);
      return () => { if (host.resetHooks.get(id) === fn) host.resetHooks.delete(id); };
    },
    registerSnapshotGate: (id, gate) => {
      if (!id || host.snapshotGates.has(id)) throw new Error(`duplicate or empty snapshot gate '${id}'`);
      host.snapshotGates.set(id, gate);
      return () => { if (host.snapshotGates.get(id) === gate) host.snapshotGates.delete(id); };
    },
    holdProgress: (until) => {
      const barrier: Promise<void> = Promise.all([host.barrier?.catch(() => {}), until.catch(() => {})])
        .then(() => undefined);
      host.barrier = barrier;
      void barrier.then(() => {
        if (host.barrier === barrier) host.barrier = null;
      });
    },
  };
  installRunCompletenessGate(events, state);
  return events;
}

/** Scheduling callbacks can enter the runner from scripts or model code outside a tick. */
export function runnerScheduler<T extends { handle: TweenHandle }>(state: DesRunPreparationState,
  def: MaterialFlowDefinition, getEntityId: () => number, host: {
    manager: DESManager; dispatchByType: Map<string, HookDispatch>; eventTweens: Map<number, T[]>;
    attachTweens(data: unknown, duration: number): T[]; cancelTween(handle: TweenHandle): void;
  }): SelfScheduler {
  const manager = host.manager;
  const ensureDispatch = (): HookDispatch => {
    let d = host.dispatchByType.get(def.type);
    if (!d) {
      d = registerDesHooks(def);
      host.dispatchByType.set(def.type, d);
    }
    return d;
  };

  const schedule = (
    atTime: number,
    hook: DesHookName,
    mu: MU | null | undefined,
    data: unknown,
    relative: boolean,
  ): number => {
    const preparation = beginPreparationOperation(state);
    try {
      const dispatch = ensureDispatch();
      // The action index was registered under MF.<type>.<suffix> ONCE
      // (registerDesHooks) — scheduling goes by INDEX, so no string is built or
      // resolved per event (R3, GC-free).
      const idx = dispatch.indexBySuffix.get(hook);
      if (idx === undefined) {
        throw new Error(`DES: hook '${hook}' is not declared on def.des of type '${def.type}'`);
      }
      const entityId = getEntityId();
      const muId = mu && typeof (mu as { id?: number }).id === 'number' ? (mu as { id: number }).id : -1;
      // GC discipline: a REGISTERED MU rides the queue as its integer id and is
      // resolved back via manager.getMU() at dispatch (des-hook-adapter). A
      // payload object + side-channel Map entry is only allocated when there is
      // real user data, or an MU the queue id cannot round-trip (unregistered /
      // identity mismatch — e.g. a test literal `{ id: 1 }`).
      const muRidesQueue = muId >= 0 && manager.getMU(muId) === (mu as unknown);
      const payload: HookEventData | null =
        data != null || (mu != null && !muRidesQueue)
          ? { mu: muRidesQueue ? null : mu ?? null, data }
          : null;
      // plan-558: an optional `data.priority` (higher fires first at the
      // same time) — the moving-block flush runs AFTER all same-time events.
      const prio = typeof (data as { priority?: unknown } | null)?.priority === 'number'
        ? (data as { priority: number }).priority : 0;
      const eventId = relative
        ? manager.scheduleInByIndex(atTime, idx, entityId, muId, prio, payload)
        : manager.scheduleEventByIndex(atTime, idx, entityId, muId, prio, payload);

      // Attach a tween for the scheduled DURATION (Plan 194 §3.1). A `des` block
      // passes a `TweenSpec` as the event `data`; the runner registers it on its
      // tween registry keyed by the event window (t0 = now, duration = the
      // scheduled interval). The public side never touches the registry — it only
      // describes the interpolation, keeping the tween coupling private.
      const tweens = host.attachTweens(
        data,
        relative ? atTime : atTime - manager.currentTime,
      );
      if (tweens.length > 0) host.eventTweens.set(eventId, tweens);

      return eventId;
    } catch (error) { return refuseReleased(preparation, error, 'event scheduling'); } finally { preparation?.leave(); }
  };

  return {
    in: (delay, hook, mu, data) => schedule(delay, hook, mu, data, true),
    at: (time, hook, mu, data) => schedule(time, hook, mu, data, false),
    cancel: (eventId: number) => {
      const tweens = host.eventTweens.get(eventId);
      if (tweens) for (const tween of tweens) host.cancelTween(tween.handle);
      host.eventTweens.delete(eventId);
      manager.cancelEvent(eventId);
    },
    get now(): number { return manager.currentTime; },
    get nextEventTime(): number { return manager.nextEventTime; },
  };
}
