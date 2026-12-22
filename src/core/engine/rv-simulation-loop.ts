// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SimulationLoop - Accumulator-based fixed timestep loop (Unity FixedUpdate pattern):
 * `onFixedUpdate` at a fixed rate (default 60 Hz) regardless of frame rate, then
 * `onRender` once per frame. Frames come from `renderer.setAnimationLoop` (WebXR) or,
 * without a renderer, from `requestAnimationFrame`.
 *
 * Frame-rate cap (plan-568): with `minFrameInterval > 0` every callback still integrates;
 * only `onRender` is rate-limited, so simulated time is identical with and without a cap.
 *
 * Hybrid clock (plan-2330): an optional {@link SimClockSource} (worker, `rv-sim-clock.ts`)
 * wakes the main thread; a wake integrates only when no frame arrived for
 * {@link SIM_CLOCK_STALL_SECONDS} (hidden tab), and the next frame takes over. Both paths
 * share `lastTime` (never moves backwards) and the one `advanceAccumulator`. A clock block
 * never renders; it reports its sub-steps through {@link SimulationLoop.onClockAdvance}.
 *
 * Clock as primary pace maker (plan-2360): lives in the on-demand module
 * `rv-sim-clock-primary.ts`; this file only holds the hooks it attaches to.
 *
 * Time scale (plan-2676, Unity FixedUpdate with timeScale): the speed factor N
 * ({@link SimulationLoop.speedProvider}) multiplies the CLAMPED wall frame time before it
 * enters the accumulator, so the accumulator holds SIM seconds and the fixed step stays
 * `fixedTimeStep` sim seconds at every factor: N x more (or fewer) steps per frame, never
 * longer ones. Drives, clocks and PLC scans read the nominal step. Above x1 the sub-step
 * ceiling grows with N and an acceleration budget of {@link SIM_STEP_BUDGET_MS} per block
 * caps the work; what it cannot do is booked as {@link SimulationLoop.unreachedSimSeconds}.
 */

import { SimLoadMeter } from './rv-sim-load-meter';
import type { SimClockSource } from './rv-sim-clock';
import type { ClockPrimary } from './rv-sim-clock-primary';
import type { RenderingMode } from '../sim-rendering-settings-store';

/** Early-tick tolerance of the render deadline in seconds (rAF jitter). */
export const RENDER_DEADLINE_TOLERANCE = 0.001;

/** Longer callback gaps restart load sampling without changing simulation accounting. */
export const MAX_METER_GAP_SECONDS = 2;

/** Frame-time clamp (spiral-of-death guard) in seconds, shared by every tick path. */
export const FRAME_TIME_CLAMP_SECONDS = 0.1;

/** Hybrid hand-over threshold in seconds (plan-2330): a clock tick integrates only when
 *  no rendered frame arrived for longer than this. Equal to the frame clamp on purpose. */
export const SIM_CLOCK_STALL_SECONDS = 0.1;

/** Default fixed simulation step rate in Hz — the step the viewer runs every model with. */
export const DEFAULT_FIXED_STEP_HZ = 60;

/**
 * Default primary-clock budget and acceleration limit above x1, in ms of step work.
 * The primary clock may opt into a larger allowance through x1. Steps always finish.
 */
export const SIM_STEP_BUDGET_MS = 12;

/** A usable time scale: finite and >= 0, else 1 (a broken provider never stops the loop). */
export function sanitizeTimeScale(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 1;
}

/**
 * plan-2330 3a — wall time (s) ONE block (frame or clock wake-up) may integrate in full;
 * equals the frame clamp. Above it: `clampedSeconds`; steps left after the sub-step
 * ceiling: `droppedBacklogSeconds`; sustained overload shows as realtime factor < 1.
 */
export const SUBSTEP_WINDOW_SECONDS = FRAME_TIME_CLAMP_SECONDS;

/** Sub-step ceiling of a step: the steps that fit {@link SUBSTEP_WINDOW_SECONDS}
 *  (6 at 60 Hz, 25 at 250 Hz). Rounded, never below 1. */
export function maxSubStepsForStep(fixedTimeStep: number): number {
  if (!(fixedTimeStep > 0) || !Number.isFinite(fixedTimeStep)) return 1;
  return Math.max(1, Math.round(SUBSTEP_WINDOW_SECONDS / fixedTimeStep));
}

/** plan-2676: the sub-step ceiling of a block at time scale `scale` - the base ceiling
 *  ({@link maxSubStepsForStep}) up to x1, `ceil(base x N)` above (the window in sim time). */
export function maxSubStepsForScale(baseSubSteps: number, scale: number): number {
  return scale > 1 ? Math.ceil(baseSubSteps * scale) : baseSubSteps;
}

/**
 * Index of the fixed step running inside its block: 0 for the first step AND for every
 * step outside a loop block. plan-2330 3b: wall-time work (the DES FastForward slice) runs
 * on step 0 only. Module state: all loops run on the main thread and reset it per block.
 */
let blockSubstep = 0;

/**
 * plan-2676 F8: true while a step 1..N of a block runs AFTER a step-boundary walk
 * ({@link SimulationLoop.onStepBoundary}) - its world matrices then hold the pose of the
 * PREVIOUS fixed step, exactly what step 0 sees after the render walk. False on step 0
 * and in a block nobody wired a walk for (`rv-world-matrix` then refreshes the chain).
 */
let blockStepWalked = false;

/** See {@link blockSubstep}: 0 = first step of a block (or a step outside any block). */
export function currentBlockSubstep(): number { return blockSubstep; }

/** See {@link blockStepWalked}: the scene was walked between the previous step and this one. */
export function currentStepWalked(): boolean { return blockStepWalked; }

/** Mark the step index of a block driven OUTSIDE a loop (capture); `walked` = the caller
 *  walked the scene before this step (plan-2676 F8). Call with 0 after it. */
export function setBlockSubstep(index: number, walked = false): void {
  blockSubstep = index > 0 ? index : 0;
  blockStepWalked = blockSubstep > 0 && walked;
}

function defaultPageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

/** Hz of a step, rounded to 1e-6 so `1 / (1 / 60)` reads 60. */
function stepHz(fixedTimeStep: number): number {
  return Math.round((1 / fixedTimeStep) * 1e6) / 1e6;
}

/** Minimal interface for a renderer that can drive the animation loop (e.g. WebGLRenderer). */
export interface AnimationLoopRenderer {
  setAnimationLoop(callback: ((time: DOMHighResTimeStamp) => void) | null): void;
}

export class SimulationLoop {
  renderTiming: import('./rv-render-timing').RVRenderTiming | null = null;
  /** Browser interruptions are diagnostics, never a catch-up request. */
  onBrowserPause: ((lostSeconds: number) => void) | null = null;
  private browserFrozen = false;
  noteBrowserFreeze(): void {
    this.browserFrozen = this.running && this.backgroundClockEnabled && !this.isPaused && this.integrationEnabled;
    this.noteInterruption();
  }
  get clockStatus() {
    const sample = this.loadMeter.read();
    const active = this.running && !this.isPaused && this.integrationEnabled;
    const fresh = active && this.loadMeter.isFresh(performance.now());
    const cadence = this.clockSource?.wakeCadence?.();
    return { targetHz: stepHz(this.fixedTimeStep), maxSubSteps: this.maxSubSteps,
      clockPrimary: this._clockPrimaryActive, clockPrimaryRequested: this._primary !== null,
      renderBound: fresh && this._clockPrimaryActive && sample.renderBound === true,
      wakeIntervalMs: cadence?.intervalMs ?? null,
      achievedWakeHz: cadence?.achievedHz ?? null,
      wakeCadenceHeld: cadence?.held ?? null,
      staleTicksDropped: this.clockSource?.staleTicksDropped ?? 0,
      clampedSeconds: this._clampedSeconds, droppedBacklogSeconds: this._droppedBacklogSeconds,
      timeScale: this._timeScale, unreachedSimSeconds: this._unreachedSimSeconds,
      executedStepsPerSecond: fresh ? this.loadMeter.executedStepsPerSecond : 0,
      realtimeFactor: fresh ? sample.realtimeFactor : 0, lostSimSeconds: this.lostSimSeconds,
      source: active ? (this.clockDriving ? this.clockSource?.source ?? 'worker' : 'raf') : 'none',
      backgroundEnabled: this.backgroundClockEnabled, renderingMode: this.renderingMode,
      workerState: this.clockSource?.state ?? (this.clockSource?.running ? 'running' : 'stopped') };
  }
  /** Continuous-loop telemetry; independent of render throttling and perf probes. */
  readonly loadMeter = new SimLoadMeter();
  /** Injectable clock for timing the outermost fixed-update callback, in ms. */
  stepClock: () => number = () => performance.now();
  /**
   * plan-2676: the time scale N of the next block (the effective speed factor; the viewer
   * wires the speed override, and 1 while DES is active). Read once per block, sanitized
   * ({@link sanitizeTimeScale}); 0 = no step runs.
   */
  speedProvider: () => number = () => 1;
  suspendMeter: (() => boolean) | null = null;
  /** Resume consumes one frame as a new wall-clock baseline. */
  private meterWasActive = true;
  /** Fixed step in seconds; change it through {@link setFixedTimeStepHz}. */
  fixedTimeStep = 1 / DEFAULT_FIXED_STEP_HZ; // 16.67ms
  /** Hard ceiling on sub-steps per block ({@link maxSubStepsForStep}); the backlog
   *  beyond it is dropped (real-time pacing over catch-up). */
  maxSubSteps = maxSubStepsForStep(1 / DEFAULT_FIXED_STEP_HZ);
  private accumulator = 0;
  /** Shared integration baseline of every tick path (s). Never moves backwards. */
  private lastTime = 0;
  private running = false;
  /** Fixed updates executed by the last `advanceAccumulator` call. */
  private _lastSubsteps = 0;

  // -- Hybrid background clock (plan-2330) ------------------------------
  /** Injectable wall clock in SECONDS (same base as rAF/XR frame times / 1000). */
  wallClock: () => number = () => performance.now() / 1000;
  /** Hand-over threshold in seconds; see {@link SIM_CLOCK_STALL_SECONDS}. */
  stallSeconds = SIM_CLOCK_STALL_SECONDS;
  /** Called after a non-rendered block that executed fixed updates (clock or render gate). */
  onClockAdvance: ((substeps: number) => void) | null = null;
  private _clockSource: SimClockSource | null = null;
  private _backgroundClockEnabled = true;
  /** Wall time (s) of the last rendered-frame callback. */
  private _lastFrameAt = 0;
  /** True once a clock tick integrated since the last rendered frame. */
  private _clockDriving = false;
  /** True once a clock tick wrote `lastTime` since `start()` (first-frame baseline rule). */
  private _clockDroveSinceStart = false;
  /** Clock ticks that integrated (diagnostics; reset by `resetLostTimeCounters`). */
  private _clockTicks = 0;

  // -- Hooks of the on-demand clock-primary controller (plan-2360) ------
  /** Whether the page is hidden (injectable). Read only while the clock is primary. */
  pageHidden: () => boolean = defaultPageHidden;
  private _primary: ClockPrimary | null = null;
  private _clockPrimaryActive = false;
  /** Stall baseline (s), measured from completion of the last primary block. */
  private _lastClockAt = 0;
  private _heldHidden = false;
  /** Frame time (s) of the previous rendered-frame callback (render-only frame time). */
  private _prevFrameTime = 0;
  private renderer: AnimationLoopRenderer | null;
  /** Sentinel: first renderer-driven tick sets the baseline time. */
  private rendererFirstTick = false;

  /** Active pause reasons — simulation runs only when this set is empty; each system
   *  releases its own reason. Rendering is not affected. */
  private _pauseReasons = new Set<string>();

  /** Time-integration master gate, INDEPENDENT of pause reasons (detached workspace
   *  modes). While false no fixed update runs and the accumulator drains. */
  private _integrationEnabled = true;

  // ── Lost-simulation-time accounting (plan-465) ────────────────────────
  /** Real seconds discarded by the frame-time clamp. */
  private _clampedSeconds = 0;
  /** Real seconds discarded as backlog after the sub-step ceiling. */
  private _droppedBacklogSeconds = 0;
  /** Real seconds with integration intentionally off (pause, detached, hidden page with
   *  the background setting off). NOT a loss. */
  private _pausedSeconds = 0;
  /** plan-2676: SIM seconds discarded above x1 (budget or ceiling) - "not reached", booked
   *  in addition to (never instead of) the wall-second backlog of the same remainder. */
  private _unreachedSimSeconds = 0;
  /** plan-2676: SIM seconds requested by integrating blocks (clamped wall time x N). */
  private _requestedSimSeconds = 0;
  /** plan-2676: fixed steps executed by integrating blocks (conservation check). */
  private _executedSteps = 0;
  /** plan-2676: time scale used by the last block. */
  private _timeScale = 1;

  // ── Render frame-rate cap (plan-568) ──────────────────────────────────
  /** Minimum seconds between two `onRender` calls; 0 = no cap. */
  private _minFrameInterval = 0;
  renderingMode: RenderingMode = 'full';
  private _renderingFrameInterval = 0;
  /** Independent of the FPS cap; configured by the lazy viewer preference binding. */
  set renderingFrameInterval(seconds: number) {
    this._renderingFrameInterval = seconds;
  }
  frameIntervalOverride?: () => number;
  get baseFrameInterval(): number { return Math.max(this._minFrameInterval, this._renderingFrameInterval); }
  get effectiveFrameInterval(): number { return Math.max(this.baseFrameInterval, this.frameIntervalOverride?.() ?? 0); }
  private deadlineInterval = 0;
  /** Wall time (s) at which the next capped render is due. 0 = render now. */
  private _nextRenderAt = 0;
  /** Frame time accumulated across skipped renders, handed to the next `onRender`. */
  private _pendingRenderTime = 0;

  /** Optional guard: returning `false` disables the cap for this callback (XR, capture). */
  shouldThrottle: (() => boolean) | null = null;
  /** While true the cap is effectively off (perf measurements). */
  renderCapSuppressed = false;

  onFixedUpdate: (dt: number) => void = () => {};
  /**
   * plan-2676 F8: called BEFORE steps 1..N of a block (never before step 0, so one step
   * per frame is unchanged) - the viewer walks the scene (`scene.updateMatrixWorld()`),
   * the same walk the render does between blocks. Every step then reads the pose of the
   * previous fixed step, whatever the grouping of steps into frames. Counted as step work.
   */
  onStepBoundary: (() => void) | null = null;
  onBlockEnd: () => void = () => {};
  onRender: (frameTime: number) => void = () => {};

  constructor(renderer?: AnimationLoopRenderer) {
    this.renderer = renderer ?? null;
  }

  /** True if any reason is currently holding the simulation paused. */
  get isPaused(): boolean { return this._pauseReasons.size > 0; }

  /** Snapshot of active pause reasons (for diagnostics / UI badges). */
  get pauseReasons(): readonly string[] { return [...this._pauseReasons]; }

  /**
   * Request or release a pause. Returns `true` if the overall pause state changed
   * (idle ↔ paused), so callers emit transition events only once.
   */
  setPaused(reason: string, paused: boolean): boolean {
    const wasPaused = this.isPaused;
    if (paused) this._pauseReasons.add(reason);
    else this._pauseReasons.delete(reason);
    if (paused && !wasPaused) this.renderTiming?.onPause();
    return wasPaused !== this.isPaused;
  }

  /** The fixed step rate in Hz (`1 / fixedTimeStep`, rounded). */
  get fixedTimeStepHz(): number { return stepHz(this.fixedTimeStep); }

  /**
   * plan-2330 — set the fixed step rate (Hz) and its sub-step ceiling while the
   * simulation is stopped; the accumulator restarts. False for an invalid rate.
   */
  setFixedTimeStepHz(hz: number): boolean {
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz <= 0) return false;
    const dt = 1 / hz;
    if (dt !== this.fixedTimeStep) this.accumulator = 0;
    this.fixedTimeStep = dt;
    this.maxSubSteps = maxSubStepsForStep(dt);
    return true;
  }

  /**
   * plan-2360 — change the step rate while the simulation RUNS: the accumulator keeps its
   * remainder; only a part above {@link SUBSTEP_WINDOW_SECONDS} x N (plan-2676: the
   * accumulator holds sim seconds) is dropped, booked as `droppedBacklogSeconds` (wall
   * seconds, part / N) and, above x1, as `unreachedSimSeconds`. False for an invalid rate.
   */
  switchFixedTimeStepHz(hz: number): boolean {
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz <= 0) return false;
    const dt = 1 / hz;
    this.fixedTimeStep = dt;
    this.maxSubSteps = maxSubStepsForStep(dt);
    const scale = this._timeScale;
    const cap = scale > 1 ? SUBSTEP_WINDOW_SECONDS * scale : SUBSTEP_WINDOW_SECONDS;
    if (this.accumulator > cap) {
      this.bookDiscarded(this.accumulator - cap, scale);
      this.accumulator = cap;
    }
    return true;
  }

  /** Book a discarded remainder of `simSeconds`: as wall seconds (r / N) in the backlog -
   *  at x1 exactly the pre-plan-2676 booking - and above x1 also as unreached sim seconds.
   *  Returns the wall part. */
  private bookDiscarded(simSeconds: number, scale: number): number {
    const wall = scale > 0 && scale !== 1 ? simSeconds / scale : simSeconds;
    this._droppedBacklogSeconds += wall;
    if (scale > 1) this._unreachedSimSeconds += simSeconds;
    return wall;
  }

  /** Wall time (s) in the accumulator that is not simulated yet (diagnostics / tests). */
  get accumulatorSeconds(): number { return this.accumulator; }

  /** The clock-primary controller attached by `setClockPrimary` (`rv-sim-clock-primary`). */
  get clockPrimaryController(): ClockPrimary | null { return this._primary; }

  /** The clock was asked to be the primary pace maker. */
  get clockPrimaryRequested(): boolean { return this._primary !== null; }

  /** The clock IS the primary pace maker right now (requested and a working source). */
  get clockPrimary(): boolean { return this._clockPrimaryActive; }

  /** Internal hook of `rv-sim-clock-primary`: attach (or with `null` detach) the controller. */
  attachClockPrimary(controller: ClockPrimary | null): void {
    this._primary = controller;
    if (controller === null) this._clockPrimaryActive = false;
    this.syncClockSource();
    controller?.refresh();
  }

  /** Internal hook of `rv-sim-clock-primary`: the request is (not) in force. */
  markClockPrimaryActive(active: boolean): void {
    this._clockPrimaryActive = active;
    // A frame must not take over before the first wake-up had a chance.
    if (active) this._lastClockAt = this.wallClock();
  }

  /** Whether fixed-update time integration is enabled (see {@link setIntegrationEnabled}). */
  get integrationEnabled(): boolean { return this._integrationEnabled; }

  /**
   * Master gate for fixed-update time integration, orthogonal to pause reasons; cannot
   * be released by `setPaused`. Rendering is unaffected.
   */
  setIntegrationEnabled(enabled: boolean): void {
    this._integrationEnabled = enabled;
  }

  /** Treat the next callback as a new load-meter baseline after a browser interruption. */
  noteInterruption(): void {
    this.meterWasActive = false;
  }

  /**
   * Install (or remove with `null`) the background clock source. The loop starts and
   * stops it from then on; the previous source is stopped, not disposed.
   */
  setClockSource(source: SimClockSource | null): void {
    if (source === this._clockSource) return;
    this._clockSource?.stop();
    this._clockSource = source;
    this._clockDriving = false;
    if (this._primary !== null) source?.setIntervalMs?.(this._primary.wakeMs);
    this.syncClockSource();
    this._primary?.refresh();
  }

  /** The installed background clock source, if any. */
  get clockSource(): SimClockSource | null { return this._clockSource; }

  /** Viewer setting *Keep simulating in background* (default true). `false` = the clock
   *  is stopped (hybrid) or, with the clock primary, a hidden page pauses. */
  get backgroundClockEnabled(): boolean { return this._backgroundClockEnabled; }
  set backgroundClockEnabled(enabled: boolean) {
    const v = enabled !== false;
    if (v === this._backgroundClockEnabled) return;
    this._backgroundClockEnabled = v;
    if (!v && !this._clockPrimaryActive) this._clockDriving = false;
    this.syncClockSource();
    this._primary?.refresh();
  }

  /** True while the background clock (not rendered frames) drives integration. */
  get clockDriving(): boolean { return this._clockDriving; }

  /** Clock ticks that actually integrated since the last counter reset. */
  get clockTicks(): number { return this._clockTicks; }

  /** Whether the loop is started (between `start()` and `stop()`). */
  get isRunning(): boolean { return this.running; }

  private syncClockSource(): void {
    const src = this._clockSource;
    if (!src) return;
    if (this.running && (this._backgroundClockEnabled || this._primary !== null)) src.start();
    else src.stop();
  }

  /** Real seconds dropped by the frame-time clamp since the last reset. */
  get clampedSeconds(): number { return this._clampedSeconds; }

  /** Real seconds dropped as fixed-update backlog since the last reset. */
  get droppedBacklogSeconds(): number { return this._droppedBacklogSeconds; }

  /** Real seconds spent paused / with integration disabled since the last reset. */
  get pausedSeconds(): number { return this._pausedSeconds; }

  /** plan-2676: sim seconds the acceleration could not reach (N > 1) since the last reset. */
  get unreachedSimSeconds(): number { return this._unreachedSimSeconds; }

  /** plan-2676: sim seconds requested (clamped wall time x N) since the last reset. At one
   *  step rate: `requested = executedSteps x fixedTimeStep + accumulatorSeconds + discarded`,
   *  where above x1 the discarded part is exactly `unreachedSimSeconds`. */
  get requestedSimSeconds(): number { return this._requestedSimSeconds; }

  /** plan-2676: fixed steps executed by the loop's blocks since the last reset. */
  get executedSteps(): number { return this._executedSteps; }

  /** plan-2676: time scale N of the last block (1 before the first). */
  get timeScale(): number { return this._timeScale; }

  /** Simulated time lost against wall clock while the simulation should run:
   *  clamp + backlog. Pause time is excluded on purpose. */
  get lostSimSeconds(): number { return this._clampedSeconds + this._droppedBacklogSeconds; }

  /** Minimum seconds between two renders (0 = uncapped); applies on the next callback. */
  get minFrameInterval(): number { return this._minFrameInterval; }
  set minFrameInterval(seconds: number) {
    this._minFrameInterval = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  /** Zero all lost-time counters (used by the perf probe between runs). */
  resetLostTimeCounters(): void {
    this._clampedSeconds = 0;
    this._droppedBacklogSeconds = 0;
    this._pausedSeconds = 0;
    this._unreachedSimSeconds = 0;
    this._requestedSimSeconds = 0;
    this._executedSteps = 0;
    this._clockTicks = 0;
    this.loadMeter.reset();
  }

  /**
   * The ONE accumulator step of every tick path, so the lost-time counters are identical
   * in all of them (plan-465). Returns the CLAMPED frame time for `onRender`.
   */
  private advanceAccumulator(rawFrameTime: number, clockPrimaryBlock = false): number {
    // A rAF/XR frame time can lie before a clock tick's `now`: never integrate negative time.
    if (!(rawFrameTime > 0)) rawFrameTime = 0;
    if (!this.isPaused && this.integrationEnabled && this.backgroundClockEnabled
      && (this.browserFrozen || (this._clockDriving && rawFrameTime > FRAME_TIME_CLAMP_SECONDS))) {
      if (rawFrameTime > FRAME_TIME_CLAMP_SECONDS) this.onBrowserPause?.(rawFrameTime - FRAME_TIME_CLAMP_SECONDS);
    }
    this.browserFrozen = false;
    let frameTime = rawFrameTime;
    this._lastSubsteps = 0;
    const eligible = !(this.isPaused || !this._integrationEnabled || this.suspendMeter?.() === true
      || rawFrameTime > MAX_METER_GAP_SECONDS);
    const meterActive = eligible && this.meterWasActive;
    this.meterWasActive = eligible;
    let frameLostSeconds = 0;

    // Clamp (spiral-of-death guard): the discarded part is lost real time.
    if (frameTime > FRAME_TIME_CLAMP_SECONDS) {
      frameLostSeconds += frameTime - FRAME_TIME_CLAMP_SECONDS;
      this._clampedSeconds += frameTime - FRAME_TIME_CLAMP_SECONDS;
      frameTime = FRAME_TIME_CLAMP_SECONDS;
    }

    const scale = sanitizeTimeScale(this.speedProvider());
    this._timeScale = scale;
    if (this.isPaused || !this._integrationEnabled) {
      // Drain so a resume does not catch up seconds of drives, sensors and logic.
      this._pausedSeconds += frameTime;
      this.accumulator = 0;
      this.loadMeter.record(rawFrameTime, 0, 0, scale, 0, false, this.fixedTimeStep);
      return frameTime;
    }

    // plan-2676 F1: wall clamp first, then x N - the accumulator holds sim seconds.
    const simTime = scale === 1 ? frameTime : frameTime * scale;
    this.accumulator += simTime;
    this._requestedSimSeconds += simTime;
    let substeps = 0;
    let stepMs = 0;
    const primary = clockPrimaryBlock ? this._primary : null;
    // plan-2676 D2: acceleration budget only above x1, and only where no primary budget runs.
    const accelBudget = scale > 1 && primary === null;
    let accelBudgetReached = false;
    const maxSteps = maxSubStepsForScale(this.maxSubSteps, scale);
    if (primary !== null) primary.openBlock(frameTime, scale);
    try {
      while (this.accumulator >= this.fixedTimeStep && substeps < maxSteps) {
        if (substeps > 0 && this.onStepBoundary !== null) {
          const walkStart = this.stepClock();
          this.onStepBoundary();
          stepMs += this.stepClock() - walkStart;
          blockStepWalked = true;
        }
        blockSubstep = substeps;
        const stepStart = this.stepClock();
        this.onFixedUpdate(this.fixedTimeStep);
        stepMs += this.stepClock() - stepStart;
        this.accumulator -= this.fixedTimeStep;
        substeps++;
        if (primary?.shouldYield(stepMs)) break;
        if (accelBudget && stepMs >= SIM_STEP_BUDGET_MS) { accelBudgetReached = true; break; }
      }
    } finally {
      blockSubstep = 0;
      blockStepWalked = false;
      if (primary !== null) primary.closeBlock();
    }
    if (substeps > 0) {
      const blockStart = this.stepClock();
      this.onBlockEnd();
      stepMs += this.stepClock() - blockStart;
      primary?.shouldYield(stepMs);
    }
    this._lastSubsteps = substeps;
    this._executedSteps += substeps;
    // A budget break drops even a partial remainder; never repay overloaded work.
    if (this.accumulator > this.fixedTimeStep || primary?.budgetReached || accelBudgetReached) {
      frameLostSeconds += this.bookDiscarded(this.accumulator, scale);
      this.accumulator = 0;
    }
    this.loadMeter.record(rawFrameTime, substeps, stepMs, scale, frameLostSeconds, meterActive, this.fixedTimeStep);
    return frameTime;
  }

  /**
   * Render gate shared by every tick path: only the `onRender` dispatch is rate-limited;
   * a skipped callback keeps its frame time for the next render. No allocation.
   */
  private dispatchRender(now: number, frameTime: number): void {
    this._pendingRenderTime += frameTime;
    const interval = this.effectiveFrameInterval;
    if (this.deadlineInterval !== interval) {
      this.deadlineInterval = interval;
      this._nextRenderAt = 0;
    }
    if (interval > 0 && !this.renderCapSuppressed && (this.shouldThrottle === null || this.shouldThrottle())) {
      const due = this._nextRenderAt;
      if (now < due - RENDER_DEADLINE_TOLERANCE) {
        if (this._lastSubsteps > 0) this.onClockAdvance?.(this._lastSubsteps);
        return;
      }
      // Carry the deadline forward by one interval (late ticks keep the grid); an early
      // tick inside the tolerance re-anchors; far behind starts a fresh grid.
      const next = (now < due ? now : due) + interval;
      this._nextRenderAt = next <= now ? now + interval : next;
    } else {
      this._nextRenderAt = 0;
    }
    const ft = this._pendingRenderTime;
    this._pendingRenderTime = 0;
    this.onRender(ft);
  }

  start() {
    this.running = true;
    this._nextRenderAt = 0;
    this._pendingRenderTime = 0;
    // Baseline for the clock, so a tick before the first frame neither integrates
    // `now - 0` nor hands over early.
    const wall = this.wallClock();
    this._lastFrameAt = wall;
    this._lastClockAt = wall;
    this._prevFrameTime = wall;
    this._clockDriving = false;
    this._clockDroveSinceStart = false;
    // Before the first (legacy, synchronous) frame, so it sees whether the clock is primary.
    this.syncClockSource();
    this.lastTime = wall;
    if (this.renderer) {
      this.rendererFirstTick = true;
      this.renderer.setAnimationLoop((time: DOMHighResTimeStamp) => this.tickFromRenderer(time));
    } else {
      this.tick();
    }
    this._primary?.refresh();
  }

  stop() {
    this.renderTiming?.dispose();
    this.running = false;
    this._clockDriving = false;
    if (this.renderer) {
      this.renderer.setAnimationLoop(null);
    }
    this.syncClockSource();
  }

  /**
   * Background clock entry, called on every wake-up (carries no time of its own).
   * Hybrid: integrates only when the background clock is enabled and no frame arrived
   * for {@link stallSeconds}. Primary: integrates on every wake. Never renders. No allocation.
   */
  tickFromClock(): void {
    if (!this.running) return;
    this._primary?.refresh();
    const primary = this._clockPrimaryActive;
    if (!primary && !this._backgroundClockEnabled) return;
    const now = this.wallClock();
    if (primary) {
      const hide = !this._backgroundClockEnabled && this.pageHidden();
      if (hide || this._heldHidden) { this._lastClockAt = now; return this.holdHidden(now, hide); }
    } else if (!(now - this._lastFrameAt > this.stallSeconds)) {
      return;
    }
    const raw = now - this.lastTime;
    if (!(raw > 0)) return;
    this.lastTime = now;
    this._lastClockAt = now;
    const wasClockDriving = this._clockDriving;
    // Hybrid hand-over includes the intentional stall threshold, not a browser freeze.
    const freezeGap = primary ? FRAME_TIME_CLAMP_SECONDS : this.stallSeconds + FRAME_TIME_CLAMP_SECONDS;
    if (!wasClockDriving && raw > freezeGap && this.clockSource?.running) this.browserFrozen = true;
    this._clockDroveSinceStart = true;
    this._clockTicks++;
    this._clockDriving = wasClockDriving;
    this.advanceAccumulator(raw, primary);
    this._clockDriving = true;
    const substeps = this._lastSubsteps;
    if (substeps > 0 && this.onClockAdvance) this.onClockAdvance(substeps);
    // Busy time counts towards the next integration gap, but never as source silence.
    if (primary) this._lastClockAt = this.wallClock();
  }

  /**
   * plan-2360 review finding 1: a hidden page with *Keep simulating in background* off is
   * a PAUSE while the clock is primary — the gap is booked as paused, the baseline moves
   * on, nothing is caught up. Held across silence: the first callback back books it all.
   */
  private holdHidden(now: number, hide = true): void {
    const gap = now - this.lastTime;
    if (gap > 0) {
      this._pausedSeconds += gap;
      this.lastTime = now;
    }
    this._heldHidden = hide;
    this._clockDriving = false;
    this.meterWasActive = false;
  }

  /** Rendered-frame bookkeeping shared by the rAF and renderer paths: stamp the
   *  wall time (hand-back) and advance the shared baseline without going back. */
  private frameRawTime(now: number): number {
    this._lastFrameAt = this.wallClock();
    const raw = now - this.lastTime;
    if (this._clockDriving && raw > FRAME_TIME_CLAMP_SECONDS) this.browserFrozen = true;
    this._clockDriving = false;
    if (now > this.lastTime) this.lastTime = now;
    return raw;
  }

  /**
   * plan-2360: while the clock is primary and alive, a rendered frame only renders (its
   * frame time is the clamped gap to the previous frame). False = the frame integrates
   * instead (no primary clock, or silent for longer than {@link stallSeconds}).
   */
  private renderOnlyFrame(now: number): boolean {
    const p = this._primary;
    if (p === null) return false;
    p.refresh();
    const hide = this._clockPrimaryActive && !this._backgroundClockEnabled && this.pageHidden();
    if (hide || this._heldHidden) this.holdHidden(now, hide);
    if (!this._clockPrimaryActive) return false;
    const wall = this.wallClock();
    if (!hide && wall - this._lastClockAt > this.stallSeconds) return false; // silent clock: frame takes over
    this._lastFrameAt = wall;
    let ft = now - this._prevFrameTime;
    if (!(ft > 0)) ft = 0;
    else if (ft > FRAME_TIME_CLAMP_SECONDS) ft = FRAME_TIME_CLAMP_SECONDS;
    this._prevFrameTime = now;
    this._lastSubsteps = 0;
    this.dispatchRender(now, ft);
    return true;
  }

  /** Legacy path: self-scheduling via requestAnimationFrame. */
  private tick = () => {
    if (!this.running) return;
    requestAnimationFrame(() => this.tick());

    const now = this.wallClock();
    if (this.renderOnlyFrame(now)) return;
    this._prevFrameTime = now;
    const rawFrameTime = this.frameRawTime(now);

    this.dispatchRender(now, this.advanceAccumulator(rawFrameTime));
  };

  /** Renderer-driven path: called by renderer.setAnimationLoop (supports WebXR). */
  private tickFromRenderer(time: DOMHighResTimeStamp) {
    if (!this.running) return;

    const now = time / 1000;

    // First tick: establish baseline, render a zero-delta frame
    if (this.rendererFirstTick) {
      this.rendererFirstTick = false;
      this._lastFrameAt = this.wallClock();
      this._prevFrameTime = now;
      // A primary clock owns the baseline (review finding 3): moving it here would drop
      // the time between the last wake and this frame unbooked.
      if (!this._clockPrimaryActive) {
        this._clockDriving = false;
        // The frame time IS the baseline unless a clock tick already integrated since start.
        if (!this._clockDroveSinceStart || now > this.lastTime) this.lastTime = now;
      }
      this._lastSubsteps = 0;
      this.dispatchRender(now, 0);
      return;
    }

    if (this.renderOnlyFrame(now)) return;
    this._prevFrameTime = now;
    const rawFrameTime = this.frameRawTime(now);

    this.dispatchRender(now, this.advanceAccumulator(rawFrameTime));
  }
}
