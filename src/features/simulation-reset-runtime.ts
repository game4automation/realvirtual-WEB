// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * simulation-reset-runtime.ts — the per-viewer runtime of `SimulationReset`
 * (plan-2319 §2.4). Loaded only through the on-demand feature `simulation-reset`.
 *
 * One {@link SimulationResetRuntime} per viewer, living from the first activation
 * until the viewer is disposed (a feature activates once per viewer). It owns:
 *
 *  - **per instance** the edge state of `SignalReset`: `baseline`, `armed`,
 *    `pending` and the Done pulse. A delivery first moves the baseline; it only
 *    arms or triggers when it is no initial read, no replay (signals 7), comes
 *    from a synchronised source and arrives outside the reset phase. Only the
 *    first activation of the control slot arms from its level; a re-wiring by a
 *    replay (direct binding re-activated by a reconnect snapshot) keeps the lock.
 *  - **the reset coordinator**: a request plans ONE microtask job (identity,
 *    `loadGeneration`, participants). The job dispatches `sim.reset` through the
 *    registry with origin `signal` (commands-mcp 2) — never mid-tick, coalesced,
 *    dropped when another reset consumed it, its participants are gone, the
 *    model changed or the viewer was disposed. A refused command clears the
 *    request and warns; no Done.
 *  - **the lockout**: every `simulation-reset-complete` (whatever triggered it)
 *    re-baselines every instance and arms it only when its level was low when the
 *    reset started, no `true` arrived during the reset phase and it is low now
 *    (`lowAtStart && !level`). "During the reset" is the viewer's
 *    `simulationResetInProgress` flag (raised before the first `simulation-reset`
 *    listener) or this runtime's own phase; "the level when it started" is the
 *    level last delivered OUTSIDE a reset, captured on the first event of the
 *    reset — so a reset handler that runs before this runtime's listener (the PLC
 *    plugin's start-value write) can neither arm nor fake a low start. A request held true into the reset therefore stays
 *    locked even when the cold start writes its start value low; a request low
 *    throughout a Panel/MCP reset stays armed (the edge-driven store never
 *    delivers another low). Otherwise only a later synchronised, non-replay low
 *    arms again. `MinInterval` (wall clock) must have passed either way.
 *  - **the Done pulse**: started at every `simulation-reset-complete` for every
 *    instance registered in this viewer at completion, whatever triggered the
 *    reset (signal, Panel, MCP). Instances that joined during the reset pulse;
 *    removed instances do not. An open pulse restarts; an unwired / unbound Done
 *    slot writes nothing. The pulse ends after `DonePulseTime` on the
 *    simulation clock. Event-driven (DES): an `EventParticipant` whose `dueTime`
 *    is the earliest open pulse end, ordered after `core.logic`; continuous: a
 *    POST tick callback. Pause = no progress; a mode switch re-terminates the
 *    open pulses on the new clock. Registered with the first open pulse,
 *    released with the last. On the event clock a snapshot gate refuses capture
 *    and synchronous restore while a pulse is open (its remaining time is not
 *    part of the snapshot): `des-snapshot-reset-pulse-pending`.
 *
 * `model-cleared` drops only model state (instances, jobs, pulses).
 */

import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { TickStage } from '../core/rv-tick-stages';
import {
  ceilEventTimeFor, type EventParticipant, type SimEventFacade, type SnapshotGate,
} from '../core/sim-event-facade';
import {
  getRegisteredSimulationResets,
  subscribeSimulationResetHub,
  type RVSimulationReset,
} from '../core/engine/rv-simulation-reset';
import { wireBoolSignal } from '../core/engine/rv-signal-wiring';
import { isSignalSourceSynchronized } from '../core/engine/rv-signal-sync';
import type { SignalApplyContext } from '../core/engine/rv-signal-reapply-registry';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../plugins/sim-controller/sim-commands';

/** Plugin id of the runtime host (one per viewer). */
export const SIMULATION_RESET_PLUGIN_ID = 'simulation-reset-runtime';
/** Event-participant / reset-hook id on the simulation event facade. */
export const SIMULATION_RESET_PARTICIPANT = 'core.simulation-reset';
/**
 * Order after `core.logic` (10): a PLC scan at the pulse deadline still sees the
 * Done level of that instant; the release is the next evaluation in the batch.
 */
export const SIMULATION_RESET_PARTICIPANT_ORDER = 20;
/** The command a signal reset dispatches. */
export const SIMULATION_RESET_COMMAND = 'sim.reset';
/** Snapshot refusal while a Done pulse is open (message in `rv-des-snapshot-messages.ts`). */
export const SIMULATION_RESET_SNAPSHOT_PENDING_CODE = 'des-snapshot-reset-pulse-pending';

/** Seams the runtime reads time and the simulation clocks through (injectable in tests). */
export interface SimulationResetClock {
  /** Wall clock in ms (`MinInterval`). */
  wallNow(): number;
  /** The event-driven facade while the simulation runs event-driven (DES), else null. */
  eventClock(): SimEventFacade | null;
  /** Registers a continuous POST-tick callback (dt in simulation seconds). */
  onTick(cb: (dt: number) => void): () => void;
}

interface InstanceState {
  readonly component: RVSimulationReset;
  baseline: boolean;
  armed: boolean;
  /** Level was low when the current reset started and no `true` arrived during it. */
  lowAtStart: boolean;
  /** The level last delivered outside a reset (re-baselined at every complete). */
  levelOutsideReset: boolean;
  pending: boolean;
  /** True during the wiring's initial read. */
  binding: boolean;
  /**
   * The initial arming happened: the control slot was active once. Later
   * re-wirings by a replay (reconnect snapshot, re-apply) only move the baseline.
   */
  initialised: boolean;
  unwire: (() => void) | null;
  pulsing: boolean;
  /** Remaining pulse time in simulation seconds while not on an event clock. */
  pulseRemaining: number;
  /** Absolute end on the attached event clock; null = not terminated yet. */
  pulseEnd: number | null;
}

interface ResetJob {
  readonly id: number;
  readonly generation: number;
  readonly participants: Set<InstanceState>;
}

export class SimulationResetRuntime {
  private readonly _states = new Map<RVSimulationReset, InstanceState>();
  private readonly _off: Array<() => void> = [];
  private _phase: 'idle' | 'resetting' = 'idle';
  /** The reset whose `lowAtStart` was captured (viewer sequence, or 'phase' without one); null = none open. */
  private _capturedReset: number | 'phase' | null = null;
  private _job: ResetJob | null = null;
  private _jobSeq = 0;
  private _lastResetAt = -Infinity;
  private _disposed = false;
  /** True while this runtime disposes instances itself (hub notifications are its own). */
  private _bulk = false;
  // Pulse clock
  private _attached: SimEventFacade | null = null;
  private _offParticipant: (() => void) | null = null;
  private _offResetHook: (() => void) | null = null;
  private _offTick: (() => void) | null = null;
  private _lastEventNow = 0;
  private _detachQueued = false;
  private readonly _participant: EventParticipant & { readonly startPass: false };
  // Snapshot gate (event clock only): refuses while a Done pulse is open.
  private _offGate: (() => void) | null = null;
  private _gateWaiters: Array<() => void> = [];
  private readonly _gate: SnapshotGate;

  constructor(private readonly _viewer: RVViewer, private readonly _clock: SimulationResetClock) {
    this._participant = {
      // Only pulse deadlines matter: no start pass, no signal reads.
      startPass: false,
      readSet: () => [],
      dueTime: (now) => this._dueTime(now),
      settle: (now) => this._releaseDue(now),
    };
    this._gate = {
      check: () => {
        const open = [...this._states.values()].filter((st) => st.pulsing).map((st) => st.component.node.name || 'SimulationReset');
        return open.length ? { code: SIMULATION_RESET_SNAPSHOT_PENDING_CODE, detail: open.join(', ') } : null;
      },
      whenClear: () => (this._anyPulsing() ? new Promise<void>((resolve) => { this._gateWaiters.push(resolve); }) : Promise.resolve()),
    };
    this._off.push(
      subscribeSimulationResetHub((component, ctx) => this.sync(component, ctx)),
      _viewer.on('editor-structure-changed', () => this.sync()),
      _viewer.on('layout-content-added', () => this.sync()),
      _viewer.on('simulation-reset', () => this._onResetStarted()),
      _viewer.on('simulation-reset-complete', () => this._onResetComplete()),
      _viewer.on('simulation-mode-changed', () => { if (this._anyPulsing()) this._attachClock(); }),
      _viewer.on('model-cleared', () => this._clearModelState()),
    );
    this.sync();
  }

  // ── Read-only state (status, tests) ──────────────────────────────────

  /** The instances this viewer currently runs. */
  get instances(): RVSimulationReset[] { return [...this._states.keys()]; }
  /** True while a reset job waits for its microtask. */
  get hasPendingJob(): boolean { return this._job !== null; }
  /** True while the simulation clock is registered (participant or tick). */
  get hasClockRegistration(): boolean { return this._offTick !== null || this._offParticipant !== null; }

  /** True while the instance's Done pulse runs. */
  isPulsing(component: RVSimulationReset): boolean { return this._states.get(component)?.pulsing === true; }
  /** True while the instance would trigger on its next rising edge (lockout released). */
  isArmed(component: RVSimulationReset): boolean { return this._states.get(component)?.armed === true; }

  // ── Instance membership ──────────────────────────────────────────────

  /**
   * Rebuilds membership from the hub; `edited` is rewired (configuration changed).
   * `ctx` is the apply context that activated a direct binding (replay or live).
   */
  sync(edited?: RVSimulationReset, ctx?: SignalApplyContext): void {
    if (this._disposed || this._bulk) return;
    const scene = (this._viewer as { scene?: unknown }).scene;
    const live = new Set<RVSimulationReset>();
    for (const c of getRegisteredSimulationResets()) {
      // Registry membership, not scene ancestry, decides: the editor trash parks
      // live instances without disposing them.
      if (c.scene === scene && c.isRegistered) live.add(c);
    }
    for (const [c, st] of this._states) if (!live.has(c)) this._drop(st);
    for (const c of live) {
      const st = this._states.get(c);
      if (!st) {
        const created: InstanceState = {
          component: c, baseline: false, armed: false, lowAtStart: false, levelOutsideReset: false, pending: false, binding: false,
          initialised: false, unwire: null, pulsing: false, pulseRemaining: 0, pulseEnd: null,
        };
        this._states.set(c, created);
        this._wire(created);
      } else if (c === edited) this._wire(st, ctx);
    }
  }

  private _wire(st: InstanceState, ctx?: SignalApplyContext): void {
    st.unwire?.();
    st.unwire = null;
    const c = st.component;
    const store = c.signalStore;
    if (!store || !c.resetActive) {
      st.baseline = false;
      // A binding that goes away (disconnect, unbind) keeps its lock state: a
      // later replay must not find it re-armed. Never active yet = not armed.
      if (!st.initialised) st.armed = false;
      return;
    }
    const address = c.resetAddress;
    const name = address ? store.exactNameForPath(address) ?? null : null;
    const apply = (value: boolean, ctx?: SignalApplyContext): void => this._apply(st, name, value, ctx);
    st.binding = true;
    st.baseline = c.resetValue;
    try {
      st.unwire = address
        ? wireBoolSignal(store, address, apply, undefined, c.reapply ?? this._viewer.signalReapply).unsubscribe
        : c.subscribeDirectReset(apply);
    } finally { st.binding = false; }
    const initial = !st.initialised;
    st.initialised = true;
    if (this._inReset()) return; // the complete re-baselines and decides the arm
    st.levelOutsideReset = st.baseline;
    // A re-wiring by a replay (reconnect snapshot, re-apply) only moves the
    // baseline (signals 7): it is no observed low and keeps a reset lock.
    if (!initial && ctx?.replay) return;
    // The initial read, or a live delivery that re-activated the slot: a level
    // observed low is an observed low.
    st.armed = !st.baseline;
  }

  private _drop(st: InstanceState): void {
    st.unwire?.();
    st.unwire = null;
    st.pending = false;
    if (st.pulsing) this._endPulse(st);
    this._states.delete(st.component);
  }

  // ── Edge detection and lockout ───────────────────────────────────────

  private _apply(st: InstanceState, name: string | null, value: boolean, ctx?: SignalApplyContext): void {
    if (this._disposed) return;
    if (this._inReset()) {
      // Inside a reset — whatever listener wrote it: capture the start levels
      // first, then any true (replay, start value) withdraws the rearm.
      this._captureResetStart();
      st.baseline = value;
      if (value) st.lowAtStart = false;
      return;
    }
    const previous = st.baseline;
    st.baseline = value;
    st.levelOutsideReset = value;
    // Initial read and replay (reconnect) only move the baseline.
    if (st.binding || ctx?.replay) return;
    const store = st.component.signalStore;
    const source = name ? this._viewer.signalBindingManager?.getConnectSourceForTarget(name) ?? name : null;
    // The first level after a reconnect is a snapshot, not an edge.
    if (source && store && !isSignalSourceSynchronized(store, source)) return;
    if (!value) { st.armed = true; return; }
    if (previous || !st.armed) return;
    if (this._clock.wallNow() - this._lastResetAt < st.component.minInterval * 1000) return;
    st.armed = false;
    st.pending = true;
    this._request(st);
  }

  // ── Reset coordinator ────────────────────────────────────────────────

  private _request(st: InstanceState): void {
    let job = this._job;
    if (!job) {
      job = { id: ++this._jobSeq, generation: this._viewer.loadGeneration, participants: new Set() };
      this._job = job;
      const planned = job;
      // After the tick, never inside PRE/SIM; runs while paused too.
      queueMicrotask(() => { void this._runJob(planned); });
    }
    job.participants.add(st);
  }

  private async _runJob(job: ResetJob): Promise<void> {
    // Consumed by another reset, invalidated by model-cleared, or disposed.
    if (this._disposed || this._job !== job) return;
    this._job = null;
    const live = [...job.participants].filter((st) => st.pending && this._states.get(st.component) === st);
    if (live.length === 0) return;
    if (this._viewer.loadGeneration !== job.generation) {
      for (const st of live) st.pending = false;
      return;
    }
    ensureSimCommandsRegistered();
    const result = await commandRegistry.execute(SIMULATION_RESET_COMMAND, {}, { origin: 'signal', viewer: this._viewer });
    if (result.ok) return; // Done follows `simulation-reset-complete` — also for a withheld reset
    for (const st of live) st.pending = false;
    console.warn(`[SimulationReset] ${SIMULATION_RESET_COMMAND} refused (${result.kind}): ${result.reason}`);
  }

  /** True inside a reset: the viewer's flag (listener-order independent) or this runtime's phase. */
  private _inReset(): boolean {
    return this._phase === 'resetting' || this._viewer.simulationResetInProgress === true;
  }

  /** Captures `lowAtStart` once per reset, from the level last delivered outside it. */
  private _captureResetStart(): void {
    const seq = this._viewer.simulationResetSeq;
    const key: number | 'phase' = typeof seq === 'number' ? seq : 'phase';
    if (this._capturedReset !== null && this._capturedReset === key) return;
    this._capturedReset = key;
    for (const st of this._states.values()) st.lowAtStart = !st.levelOutsideReset;
  }

  private _onResetStarted(): void {
    this._captureResetStart();
    this._phase = 'resetting';
    // `resetSimulation()` is synchronous: a reset that threw before its complete
    // event must not leave every instance deaf for good.
    queueMicrotask(() => {
      if (this._phase !== 'resetting') return;
      this._phase = 'idle';
      this._capturedReset = null;
    });
  }

  private _onResetComplete(): void {
    this.sync(); // Completion-time membership includes late joins and excludes removed instances.
    this._phase = 'idle';
    this._capturedReset = null;
    // Any reset fulfils a planned job — it is consumed, never dispatched again.
    this._job = null;
    this._lastResetAt = this._clock.wallNow();
    for (const st of this._states.values()) {
      const c = st.component;
      st.baseline = c.resetActive ? c.resetValue : false;
      // Rearm only a request that was low into the reset, saw no true in it and is low now.
      st.armed = st.lowAtStart && !st.baseline;
      st.lowAtStart = false;
      st.levelOutsideReset = st.baseline;
      // Completion is the single Done trigger, also for non-requesters and withheld resets.
      st.pending = false;
      this._startPulse(st);
    }
  }

  // ── Done pulse ───────────────────────────────────────────────────────

  private _startPulse(st: InstanceState): void {
    st.pulsing = true;
    st.pulseRemaining = st.component.donePulseTime;
    st.pulseEnd = null;
    st.component.writeDone(true);
    this._attachClock();
  }

  private _endPulse(st: InstanceState): void {
    st.pulsing = false;
    st.pulseRemaining = 0;
    st.pulseEnd = null;
    st.component.writeDone(false);
    if (!this._anyPulsing()) {
      this._releaseGate();
      this._queueDetach();
    }
  }

  private _anyPulsing(): boolean {
    for (const st of this._states.values()) if (st.pulsing) return true;
    return false;
  }

  private _endOf(st: InstanceState, now: number): number {
    if (st.pulseEnd === null) {
      const startMs = now * 1000;
      const durationMs = st.pulseRemaining * 1000;
      st.pulseEnd = ceilEventTimeFor(startMs + durationMs, (ms) => ms - startMs >= durationMs);
    }
    return st.pulseEnd;
  }

  private _dueTime(now: number): number | null {
    this._lastEventNow = now;
    let earliest = Infinity;
    for (const st of this._states.values()) if (st.pulsing) earliest = Math.min(earliest, this._endOf(st, now));
    return earliest === Infinity ? null : earliest;
  }

  private _releaseDue(now: number): boolean {
    this._lastEventNow = now;
    let changed = false;
    for (const st of this._states.values()) {
      if (st.pulsing && this._endOf(st, now) <= now) { this._endPulse(st); changed = true; }
    }
    return changed;
  }

  private _tick(dt: number): void {
    const clock = this._clock.eventClock();
    if (clock !== this._attached) this._attachClock();
    if (clock) { this._lastEventNow = clock.now; return; } // the participant owns the event clock
    for (const st of this._states.values()) {
      if (!st.pulsing) continue;
      st.pulseRemaining -= dt;
      if (st.pulseRemaining <= 1e-9) this._endPulse(st);
    }
  }

  /** Puts the open pulses on the current clock: participant (event-driven) and tick (always). */
  private _attachClock(): void {
    if (this._disposed) return;
    this._detachQueued = false;
    const clock = this._clock.eventClock();
    if (clock !== this._attached) {
      this._leaveEventClock();
      if (clock) {
        this._lastEventNow = clock.now;
        this._offResetHook = clock.registerResetHook(SIMULATION_RESET_PARTICIPANT, () => this._leaveEventTime());
        this._offParticipant = clock.registerEventParticipant(
          SIMULATION_RESET_PARTICIPANT, SIMULATION_RESET_PARTICIPANT_ORDER, this._participant);
        this._attached = clock;
      }
    }
    if (clock && !this._offGate && this._anyPulsing()) {
      this._offGate = clock.registerSnapshotGate?.(SIMULATION_RESET_PARTICIPANT, this._gate) ?? null;
    }
    if (clock) {
      this._lastEventNow = clock.now;
      for (const st of this._states.values()) if (st.pulsing) this._endOf(st, clock.now);
      clock.wake(SIMULATION_RESET_PARTICIPANT);
    }
    // The tick follows mode switches while a pulse is open (and counts down in continuous).
    if (!this._offTick) this._offTick = this._clock.onTick((dt) => this._tick(dt));
  }

  /**
   * Absolute event-clock ends become remaining time (the clock is left or reset).
   * "Now" is the later of the last time this runtime saw and the facade's clock:
   * a FastForward advances the facade without a frame, a reset rewinds it.
   */
  private _leaveEventTime(): void {
    const now = Math.max(this._lastEventNow, this._attached?.now ?? -Infinity);
    for (const st of this._states.values()) {
      if (!st.pulsing || st.pulseEnd === null) continue;
      st.pulseRemaining = Math.max(0, st.pulseEnd - now);
      st.pulseEnd = null;
    }
  }

  private _leaveEventClock(): void {
    if (!this._attached) return;
    this._leaveEventTime();
    this._offGate?.(); this._offGate = null;
    this._offParticipant?.(); this._offParticipant = null;
    this._offResetHook?.(); this._offResetHook = null;
    this._attached = null;
  }

  /** Released after the current evaluation (a settle callback must not unregister itself mid-batch). */
  private _queueDetach(): void {
    if (this._detachQueued) return;
    this._detachQueued = true;
    queueMicrotask(() => {
      if (!this._detachQueued) return;
      this._detachQueued = false;
      if (!this._anyPulsing()) this._detachClock();
    });
  }

  /** Unregisters the snapshot gate and settles every `whenClear()` (last pulse ended, model cleared, disposed). */
  private _releaseGate(): void {
    this._offGate?.(); this._offGate = null;
    for (const resolve of this._gateWaiters.splice(0)) resolve();
  }

  private _detachClock(): void {
    this._leaveEventClock();
    this._offTick?.(); this._offTick = null;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  private _clearModelState(): void {
    for (const st of this._states.values()) {
      st.unwire?.();
      st.unwire = null;
      // An open pulse writes its Done back to false while writer and slot exist.
      if (st.pulsing) { st.pulsing = false; st.component.writeDone(false); }
    }
    this._states.clear();
    // `clearModel()` does not dispose components generically: the instances of
    // this viewer's scene release their slots and leave the hub here, or a later
    // model would find them still registered (same scene, old registry).
    const scene = (this._viewer as { scene?: unknown }).scene;
    this._bulk = true;
    try {
      for (const c of [...getRegisteredSimulationResets()]) {
        if (c.scene !== scene) continue;
        try { c.dispose(); } catch (e) { console.error('[SimulationReset] dispose failed:', e); }
      }
    } finally { this._bulk = false; }
    this._job = null;
    this._phase = 'idle';
    this._capturedReset = null;
    this._lastResetAt = -Infinity;
    this._detachQueued = false;
    this._releaseGate();
    this._detachClock();
  }

  dispose(): void {
    if (this._disposed) return;
    this._clearModelState();
    for (const off of this._off.splice(0)) off();
    this._disposed = true;
  }
}

/** The runtime host: one per viewer, disposed with the viewer (plugins 4). */
export class SimulationResetPlugin implements RVViewerPlugin {
  readonly id = SIMULATION_RESET_PLUGIN_ID;
  readonly core = true;
  runtime: SimulationResetRuntime | null = null;

  constructor(private readonly _clock?: Partial<SimulationResetClock>) {}

  init(viewer: RVViewer, context?: PluginContext): void {
    if (this.runtime) return;
    const ctx = context;
    this.runtime = new SimulationResetRuntime(viewer, {
      wallNow: this._clock?.wallNow ?? (() => performance.now()),
      eventClock: this._clock?.eventClock ?? (() => {
        const facade = ctx?.simEvents ?? null;
        return facade && facade.isEventDriven() ? facade : null;
      }),
      onTick: this._clock?.onTick ?? ((cb) => (ctx?.simLoop ?? viewer._simLoop).onTick(TickStage.POST, cb)),
    });
  }

  dispose(): void {
    this.runtime?.dispose();
    this.runtime = null;
  }
}
