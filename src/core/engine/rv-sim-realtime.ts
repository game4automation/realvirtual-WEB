// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT's Realtime overlay, behind a dynamic import beside the clock host. */
import { DEFAULT_FIXED_STEP_HZ, type SimulationLoop } from './rv-simulation-loop';
import { setClockPrimary, CLOCK_PRIMARY_DEFAULT_WAKE_MS } from './rv-sim-clock-primary';
import { HOLD_SECONDS, PACE_WARN, PACE_CRITICAL, WARMUP_SECONDS, isSimLoadFresh, type SimLoadSnapshot } from './rv-sim-load-meter';
import { RENDER_BOUND_HINT, isStepLoadValid, setRenderBound } from './rv-sim-render-bound';
import { getConnectPerformance, subscribeConnectPerformance, type ConnectPerformanceLevel } from '../hmi/connect-performance';
import { connectModelValuesAllowed, subscribeConnectLease } from '../hmi/connect-document-lease';
import { getConnectSnapshot, subscribeConnectStore } from '../hmi/connect-store';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import type { CommandImpl } from '../hmi/rv-command-registry';
import type { SimClockHub } from './rv-sim-clock';
import { connectClockTickSupported, type ConnectClockTickChannel } from '../../interfaces/connect-clock-tick';

/** Descending engine rates; the authored model rate is always the last rung. */
export const REALTIME_RATE_LADDER_HZ = [250, 100, 60] as const;
export const REALTIME_WAKE_MS = CLOCK_PRIMARY_DEFAULT_WAKE_MS;
/** Eligibility polling only; overload decisions run at clock-block end. */
export const REALTIME_MONITOR_MS = 100;
export const REALTIME_BLOCK_OBSERVE_MS = 250;
export const REALTIME_OVERLOAD_HOLD_SECONDS = 1.5;
export const REALTIME_STALE_TICK_RATIO = 0.2;
export const REALTIME_FALLBACK_HOLD_SECONDS = 5;
const RENDER_BOUND_HOLD_MS = 5000;
export const SIM_REALTIME_DOWNGRADED_CODE = 'sim-realtime-downgraded';
export const SIM_REALTIME_MODEL_OVERLOAD_CODE = 'sim-realtime-model-overload';
export const SIM_REALTIME_CADENCE_CODE = 'sim-realtime-clock-cadence';
export const SIM_REALTIME_FALLBACK_CODE = 'sim-realtime-fallback';
const PACE_OVERLOAD_REASON = `Reached / requested speed stayed below ${PACE_WARN} for ${HOLD_SECONDS} seconds`;

interface RealtimeStatus {
  level: ConnectPerformanceLevel;
  targetHz: number;
  effectiveHz: number;
  ladderIndex: number;
  downgradeReason: 'overload' | 'overload-fallback' | 'worker-unavailable' | null;
}

const statusReaders = new WeakMap<SimulationLoop, () => RealtimeStatus>();

/** The query enriches loop telemetry here, keeping Realtime out of the eager loop. */
export function readSimRealtimeClockStatus(loop: SimulationLoop) {
  const realtime = statusReaders.get(loop)?.() ?? {
    level: getConnectPerformance().level, targetHz: loop.fixedTimeStepHz,
    effectiveHz: loop.fixedTimeStepHz, ladderIndex: 0, downgradeReason: null,
  };
  return { ...loop.clockStatus, ...realtime };
}

export const simClockStatusImpl: CommandImpl<never, unknown> = {
  enabled: () => true,
  async run({ viewer }) {
    const { readStatus } = await import('./rv-render-stats');
    return { ...readSimRealtimeClockStatus(viewer.loop), render: readStatus(viewer.loop) };
  },
};

/** The same rate calculation serves model load, level changes and overload. */
export function effectiveStepHz(level: ConnectPerformanceLevel, modelHz: number, ladderIndex = 0): number {
  if (level !== 'Realtime') return modelHz;
  const index = Math.max(0, Math.min(REALTIME_RATE_LADDER_HZ.length - 1, Math.floor(ladderIndex)));
  return Math.max(modelHz, REALTIME_RATE_LADDER_HZ[index]);
}

/** A missing or still warming measurement cannot rule out step overload. */
function hasSpareCapacity(sample: SimLoadSnapshot, nowMs: number): boolean {
  return isStepLoadValid(sample, nowMs) && sample.tickLoadPct < 75;
}

/** Allocation-free load observer. Only a model load or a new level selection resets the ladder. */
export class RealtimeStepLadder {
  index = 0;
  floorOverloaded = false;
  fallback = false;
  overloadReason = PACE_OVERLOAD_REASON;
  private badSince = -1;
  private criticalSince = -1;
  private activeSince = -1;
  private lastSampleAt = -1;

  constructor(public modelHz: number) {}
  get hz(): number { return effectiveStepHz('Realtime', this.modelHz, this.index); }

  reset(): void {
    this.index = 0;
    this.floorOverloaded = false;
    this.fallback = false;
    this.interrupt();
  }

  /** Pause, disconnect, stale telemetry or a rate transition starts a new hold window. */
  interrupt(): void { this.badSince = this.criticalSince = this.activeSince = this.lastSampleAt = -1; }

  /** True on a downgrade, the first floor warning, or the permanent frame fallback. */
  observe(sample: SimLoadSnapshot, nowMs: number, staleTickRatio = 0, budgetReached = false): boolean {
    if (this.fallback) return false;
    const staleTicks = staleTickRatio > REALTIME_STALE_TICK_RATIO;
    const overload = staleTicks || budgetReached;
    const fresh = isSimLoadFresh(sample, nowMs) && Number.isFinite(sample.paceRatio);
    if (!fresh && !overload) {
      this.interrupt();
      return false;
    }
    // A gap is evidence of neither recovery nor a pause. Fresh low-pace samples
    // and explicit clock overload keep their hold across main-thread stalls.
    const at = nowMs;
    if (!overload && sample.sampleAtMs === this.lastSampleAt) return false;
    if (at < this.lastSampleAt) this.interrupt();
    this.lastSampleAt = sample.sampleAtMs;
    if (this.activeSince < 0) this.activeSince = at;
    const floorHz = Math.max(DEFAULT_FIXED_STEP_HZ, this.modelHz);
    // Spare capacity excuses only the permanent fallback. Keep the floor warning.
    if (this.hz === floorHz && fresh && sample.paceRatio < PACE_CRITICAL
      && (overload || !hasSpareCapacity(sample, nowMs))) {
      if (this.criticalSince < 0) this.criticalSince = at;
      if (at - this.criticalSince >= REALTIME_FALLBACK_HOLD_SECONDS * 1000) {
        this.fallback = true;
        return true;
      }
    } else this.criticalSince = -1;
    if (!overload && (at - this.activeSince < WARMUP_SECONDS * 1000 || sample.paceRatio >= PACE_WARN)) {
      this.badSince = -1;
      return false;
    }
    if (this.badSince < 0) this.badSince = at;
    const hold = overload ? REALTIME_OVERLOAD_HOLD_SECONDS : HOLD_SECONDS;
    if (at - this.badSince < hold * 1000) return false;
    this.overloadReason = staleTicks && budgetReached ? 'Ticks discarded; step budget reached'
      : staleTicks ? 'Ticks discarded' : budgetReached ? 'Step budget reached' : PACE_OVERLOAD_REASON;
    const before = this.hz;
    if (before > floorHz) {
      // Clamp the next rung at the authored model floor.
      this.index++;
      this.interrupt();
      return true;
    }
    if (this.floorOverloaded) return false;
    this.floorOverloaded = true;
    return true;
  }
}

export interface RealtimeBinding {
  readonly modelHz: number;
  applyModelHz(hz: number): void;
  dispose(): void;
}

interface RealtimeHost {
  readonly loop: SimulationLoop;
  readonly currentModelRoot: unknown;
  on(event: 'model-loaded' | 'model-cleared' | 'interface-connected' | 'interface-disconnected', cb: () => void): () => void;
}

/** Viewer-owned subscriptions; the engine knows only this narrow host and a stream accessor. */
export function wireSimRealtime(host: RealtimeHost, streamConnected: () => boolean,
  clockStream: () => ConnectClockTickChannel | null = () => null, hub?: SimClockHub): RealtimeBinding {
  const loop = host.loop;
  const ladder = new RealtimeStepLadder(loop.fixedTimeStepHz);
  let level = getConnectPerformance().level;
  let enabled = false;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let eligibilityOff: Array<() => void> = [];
  let cadenceReported: 'worker' | 'connect-tick' | 'render-bound' | null = null;
  let delayedSince = -1;
  let lastMonitorAt = -Infinity;
  let lastClockTicks = 0;
  let tickChannel: ConnectClockTickChannel | null = null;
  const onConnectTick = (seq: number, postedAtMs: number) => hub?.receiveConnectTick(seq, postedAtMs);
  const onTickTimeout = () => hub?.resetConnectTick();

  function syncTicks(eligible: boolean): void {
    const next = eligible && !ladder.fallback && hub && connectClockTickSupported(getConnectSnapshot().serverUrl)
      ? clockStream() : null;
    if (next === tickChannel) return;
    tickChannel?.disable();
    hub?.resetConnectTick();
    tickChannel = next;
    loop.clockSource?.setConnectTickEnabled?.(next !== null);
    if (next) {
      if (loop.isRunning) loop.clockSource?.start();
      next.enable(onConnectTick, onTickTimeout);
    }
  }
  const previousAdvance = loop.onClockAdvance;
  const onAdvance = (steps: number) => {
    try { previousAdvance?.(steps); }
    finally { monitor(); }
  };
  loop.onClockAdvance = onAdvance;

  statusReaders.set(loop, () => ({
    level, targetHz: effectiveStepHz(level, ladder.modelHz), effectiveHz: loop.fixedTimeStepHz,
    ladderIndex: ladder.index,
    downgradeReason: enabled && ladder.fallback ? 'overload-fallback'
      : enabled && !loop.clockPrimary ? 'worker-unavailable'
      : enabled && (ladder.index > 0 || ladder.floorOverloaded) ? 'overload' : null,
  }));

  function clearFindings(keepFallback = false): void {
    clearProblem(SIM_REALTIME_DOWNGRADED_CODE);
    clearProblem(SIM_REALTIME_MODEL_OVERLOAD_CODE);
    clearProblem(SIM_REALTIME_CADENCE_CODE);
    if (!keepFallback) clearProblem(SIM_REALTIME_FALLBACK_CODE);
    cadenceReported = null;
    resetRenderBound();
    lastMonitorAt = -Infinity;
  }

  function applyRate(): void {
    syncTicks(enabled);
    const fallbackHz = Math.max(DEFAULT_FIXED_STEP_HZ, ladder.modelHz);
    if (enabled && !ladder.fallback) {
      setClockPrimary(loop, true, { stepHz: ladder.hz, fallbackHz, wakeMs: REALTIME_WAKE_MS, adaptiveBudget: true });
    } else {
      resetRenderBound();
      // Update the fallback before detaching, including model-rate edits at reset.
      const hz = enabled ? fallbackHz : ladder.modelHz;
      if (loop.clockPrimaryController) loop.clockPrimaryController.fallbackHz = hz;
      setClockPrimary(loop, false);
      if (loop.fixedTimeStepHz !== hz) loop.switchFixedTimeStepHz(hz);
    }
  }

  function sync(): void {
    if (disposed) return;
    const snap = getConnectSnapshot();
    const next = level === 'Realtime' && !!host.currentModelRoot && snap.state === 'connected'
      && !snap.gatewayUnreachable && streamConnected() && connectModelValuesAllowed();
    syncTicks(next);
    if (next === enabled) return;
    enabled = next;
    ladder.interrupt();
    applyRate();
  }

  function canObserve(): boolean {
    return enabled && loop.clockPrimary && loop.isRunning && !loop.isPaused && loop.integrationEnabled
      && !(loop.pageHidden() && !loop.backgroundClockEnabled);
  }

  function resetRenderBound(): void {
    delayedSince = -1;
    setRenderBound(loop.loadMeter.read(), false);
    if (cadenceReported === 'render-bound') {
      clearProblem(SIM_REALTIME_CADENCE_CODE);
      cadenceReported = null;
    }
  }

  function pollEligibility(): void {
    sync();
    const active = canObserve();
    if (!active) ladder.interrupt();
    // The renderer can take over a silent clock while clockPrimary is still true.
    if (delayedSince >= 0 && (!active || !loop.clockDriving || !hasSpareCapacity(loop.loadMeter.read(), loop.wallClock() * 1000))) {
      resetRenderBound();
    }
  }

  function observeCadence(sample: SimLoadSnapshot, now: number, blockHz: number): void {
    const cadence = loop.clockSource?.wakeCadence?.();
    const source = loop.clockSource?.source ?? 'worker';
    // Long CONNECT blocks can restart the hub's measurement on every watchdog handover.
    // Only the render diagnosis can use the loop's rate while the hub is warming up.
    const wakeHz = cadence?.achievedHz ?? blockHz;
    if (loop.clockDriving && cadence?.intervalMs === REALTIME_WAKE_MS && wakeHz > 0
      && 1000 / wakeHz >= 2 * cadence.intervalMs && hasSpareCapacity(sample, now)) {
      if (delayedSince < 0) delayedSince = now;
      if (now - delayedSince >= RENDER_BOUND_HOLD_MS) {
        setRenderBound(sample, true);
        if (cadenceReported !== 'render-bound') {
          reportProblem({
            id: SIM_REALTIME_CADENCE_CODE, code: SIM_REALTIME_CADENCE_CODE, severity: 'warning',
            title: RENDER_BOUND_HINT, detail: `Measured ${wakeHz.toFixed(1)} wakes/s at a requested ${cadence.intervalMs} ms interval.`,
          });
          cadenceReported = 'render-bound';
        }
        return;
      }
    } else resetRenderBound();
    if (cadenceReported && (cadence?.held === true || source !== cadenceReported)) {
      clearProblem(SIM_REALTIME_CADENCE_CODE);
      cadenceReported = null;
    }
    if (!cadenceReported && cadence?.intervalMs === REALTIME_WAKE_MS && cadence.held === false
      && cadence.achievedHz !== null && Number.isFinite(cadence.achievedHz)) {
      reportProblem({
        id: SIM_REALTIME_CADENCE_CODE, code: SIM_REALTIME_CADENCE_CODE, severity: 'warning',
        title: `Realtime clock cannot maintain the ${REALTIME_WAKE_MS} ms cadence (${cadence.achievedHz} wakes/s achieved).`,
        detail: source === 'connect-tick'
          ? 'The gateway tick signal is arriving too slowly. Check the connection and the current clock status. The simulation step rate is preserved.'
          : 'The tab is not visible or the window is minimized; the gateway tick signal is unavailable. Edge/Chrome maintain 4 ms in the visible foreground. The simulation step rate is preserved, but signal updates arrive less often.',
      });
      cadenceReported = source;
    }
  }

  function monitor(): void {
    if (!canObserve()) { ladder.interrupt(); resetRenderBound(); return; }
    const now = loop.wallClock() * 1000;
    const sample = loop.loadMeter.read();
    const elapsed = now - lastMonitorAt;
    if (elapsed < REALTIME_BLOCK_OBSERVE_MS) {
      if (delayedSince >= 0 && (!loop.clockDriving || !hasSpareCapacity(sample, now))) resetRenderBound();
      return;
    }
    // clockTicks includes wakes without a step, which do not call onClockAdvance.
    const blockHz = (loop.clockTicks - lastClockTicks) * 1000 / elapsed;
    lastClockTicks = loop.clockTicks;
    lastMonitorAt = now;
    observeCadence(sample, now, blockHz);
    const before = ladder.hz;
    if (!ladder.observe(sample, now, loop.clockSource?.staleTickRatio?.() ?? 0,
      loop.clockPrimaryController?.budgetOverloaded(now))) return;
    applyRate();
    if (ladder.fallback) reportProblem({
      id: SIM_REALTIME_FALLBACK_CODE, code: SIM_REALTIME_FALLBACK_CODE, severity: 'warning',
      title: `Realtime switched to frame-driven simulation at ${loop.fixedTimeStepHz} Hz.`,
      detail: `Reached / requested speed stayed below ${PACE_CRITICAL} for ${REALTIME_FALLBACK_HOLD_SECONDS} seconds at the last rate. ${ladder.overloadReason}. Realtime will retry only after a new model load or performance-level selection.`,
    });
    else if (ladder.floorOverloaded) reportProblem({
      id: SIM_REALTIME_MODEL_OVERLOAD_CODE, code: SIM_REALTIME_MODEL_OVERLOAD_CODE, severity: 'warning',
      title: `Simulation cannot hold the model rate of ${ladder.modelHz} Hz.`,
      detail: `${ladder.overloadReason}. The model rate is the lower limit and remains unchanged.`,
    });
    else reportProblem({
      id: SIM_REALTIME_DOWNGRADED_CODE, code: SIM_REALTIME_DOWNGRADED_CODE, severity: 'warning',
      title: `Simulation step reduced to ${ladder.hz} Hz.`,
      detail: `This model does not hold ${before} Hz in real time: ${ladder.overloadReason}.`,
    });
  }

  function watchEligibility(): void {
    const watching = level === 'Realtime' && !!host.currentModelRoot;
    if (watching && timer === null) {
      eligibilityOff = [subscribeConnectLease(sync), subscribeConnectStore(sync),
        host.on('interface-connected', sync), host.on('interface-disconnected', sync)];
      timer = setInterval(pollEligibility, REALTIME_MONITOR_MS);
    } else if (!watching && timer !== null) {
      clearInterval(timer);
      timer = null;
      for (const off of eligibilityOff) off();
      eligibilityOff = [];
    }
    sync();
  }

  const offLevel = subscribeConnectPerformance(() => {
    const next = getConnectPerformance().level;
    if (next === level) return;
    level = next;
    ladder.reset();
    clearFindings();
    watchEligibility();
  });
  const offLoad = host.on('model-loaded', () => { ladder.reset(); clearFindings(); watchEligibility(); applyRate(); });
  const offClear = host.on('model-cleared', () => {
    enabled = false;
    ladder.modelHz = DEFAULT_FIXED_STEP_HZ;
    ladder.reset();
    clearFindings();
    applyRate();
    watchEligibility();
  });
  watchEligibility();
  return {
    get modelHz() { return ladder.modelHz; },
    applyModelHz(hz) {
      if (hz !== ladder.modelHz) {
        ladder.modelHz = hz;
        ladder.floorOverloaded = false;
        ladder.interrupt();
        clearFindings(ladder.fallback);
      }
      applyRate();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      statusReaders.delete(loop);
      if (loop.onClockAdvance === onAdvance) loop.onClockAdvance = previousAdvance;
      offLevel(); offLoad(); offClear();
      for (const off of eligibilityOff) off();
      if (timer !== null) clearInterval(timer);
      enabled = false;
      applyRate();
      clearFindings();
    },
  };
}
