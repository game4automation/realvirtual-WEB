// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const TAU_SECONDS = 2;
export const HOLD_SECONDS = 3;
export const WARMUP_SECONDS = 0.5;
export const PACE_WARN = 0.95;
export const PACE_CRITICAL = 0.8;
export const LOAD_WARN = 85;
export const LOAD_CRITICAL = 100;

export type SimLoadSeverity = 'neutral' | 'ok' | 'warn' | 'critical';

/**
 * Reused live snapshot: consumers retaining history must copy it.
 *
 * plan-2676 semantics: the loop scales its accumulator by the speed factor, so executed
 * steps already carry the acceleration. `loopPace` = simulated / wall seconds = the REACHED
 * factor; `realtimeFactor` is the same value (no second multiplication by `speed`);
 * `speed` = the REQUESTED factor; `paceRatio` = reached / requested (T4), the value the
 * severity and the realtime ladder judge. At x1 every value is bit-identical to before.
 */
export interface SimLoadSnapshot {
  loopPace: number;
  realtimeFactor: number;
  speed: number;
  /** Reached / requested factor (decayed sums, so a speed change needs no settling). */
  paceRatio: number;
  /** Decayed requested sim seconds (wall x requested factor). */
  requestedSec: number;
  tickLoadPct: number;
  meanStepMs: number;
  fixedStepMs: number;
  wallSec: number;
  simSec: number;
  lostSeconds: number;
  severity: SimLoadSeverity;
  active: boolean;
  sampleAtMs: number;
  /** Undecayed active wall time since sampling last restarted. */
  sampleSeconds?: number;
  renderBound?: boolean;
  /** Supplied by Realtime so the startup toolbar never imports its diagnostics. */
  renderHint?: string;
}

export function isSimLoadFresh(sample: SimLoadSnapshot, nowMs: number): boolean {
  const age = nowMs - sample.sampleAtMs;
  return sample.active && age >= 0 && age < 1000;
}

function nonnegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Decaying sums of continuous-loop work, independent of rendering and speed. */
export class SimLoadMeter {
  private readonly snapshot: SimLoadSnapshot = {
    loopPace: 0, realtimeFactor: 0, speed: 1, paceRatio: 0, requestedSec: 0, tickLoadPct: 0,
    meanStepMs: 0, fixedStepMs: 0, wallSec: 0, simSec: 0,
    lostSeconds: 0, severity: 'neutral', active: false, sampleAtMs: 0, sampleSeconds: 0, renderBound: false,
  };
  private stepMsSum = 0;
  private stepsSum = 0;
  private candidate: SimLoadSeverity = 'neutral';
  private candidateWall = 0;

  constructor(private readonly clock: () => number = () => performance.now()) {}

  read(): SimLoadSnapshot { return this.snapshot; }

  /** Measured fixed updates per wall second, independent of rendering. */
  get executedStepsPerSecond(): number {
    return this.snapshot.wallSec > 0 ? this.stepsSum / this.snapshot.wallSec : 0;
  }

  isFresh(nowMs: number): boolean { return isSimLoadFresh(this.snapshot, nowMs); }

  reset(): void {
    const s = this.snapshot;
    s.loopPace = s.realtimeFactor = s.tickLoadPct = s.meanStepMs = 0;
    s.paceRatio = s.requestedSec = 0;
    s.fixedStepMs = s.wallSec = s.simSec = s.lostSeconds = s.sampleAtMs = 0;
    s.speed = 1;
    s.active = s.renderBound = false;
    s.renderHint = undefined;
    s.severity = this.candidate = 'neutral';
    this.stepMsSum = this.stepsSum = s.sampleSeconds = this.candidateWall = 0;
  }

  /** stepMs is total elapsed fixed-update work in this frame, in milliseconds. `speed` is the
   *  requested factor the loop scaled this block by (plan-2676). `fixedStep` is a fallback
   *  only: the loop always passes its real step (plan-2330). */
  record(rawWallDt: number, steps: number, stepMs: number, speed: number,
    lostSeconds: number, active: boolean, fixedStep = 1 / 60): void {
    if (!active) { this.reset(); return; }
    const wall = nonnegative(rawWallDt);
    const count = nonnegative(steps);
    const step = nonnegative(fixedStep);
    const d = Math.exp(-wall / TAU_SECONDS);
    const s = this.snapshot;
    s.active = true;
    s.sampleAtMs = nonnegative(this.clock());
    s.speed = nonnegative(speed);
    s.fixedStepMs = nonnegative(step * 1000);
    s.wallSec = nonnegative(s.wallSec * d + wall);
    s.requestedSec = nonnegative(s.requestedSec * d + wall * s.speed);
    s.simSec = nonnegative(s.simSec * d + count * step);
    this.stepMsSum = nonnegative(this.stepMsSum * d + nonnegative(stepMs));
    this.stepsSum = nonnegative(this.stepsSum * d + count);
    s.sampleSeconds = nonnegative((s.sampleSeconds ?? 0) + wall);
    s.lostSeconds = nonnegative(s.lostSeconds + nonnegative(lostSeconds));
    s.loopPace = s.wallSec > 0 ? nonnegative(s.simSec / s.wallSec) : 0;
    s.realtimeFactor = s.loopPace;
    s.paceRatio = s.requestedSec > 0 ? nonnegative(s.simSec / s.requestedSec) : 0;
    s.meanStepMs = this.stepsSum > 0 ? nonnegative(this.stepMsSum / this.stepsSum) : 0;
    s.tickLoadPct = s.fixedStepMs > 0 ? nonnegative(100 * s.meanStepMs / s.fixedStepMs) : 0;

    if (s.wallSec === 0 || this.stepsSum === 0 || s.fixedStepMs === 0) {
      s.severity = this.candidate = 'neutral';
      this.candidateWall = 0;
      return;
    }
    const raw: SimLoadSeverity = s.paceRatio < PACE_CRITICAL || s.tickLoadPct > LOAD_CRITICAL
      ? 'critical' : s.paceRatio < PACE_WARN || s.tickLoadPct > LOAD_WARN ? 'warn' : 'ok';
    if (raw !== this.candidate) {
      this.candidate = raw;
      this.candidateWall = 0;
    }
    this.candidateWall += wall;
    if (s.sampleSeconds < WARMUP_SECONDS) s.severity = 'neutral';
    else if (this.candidateWall >= HOLD_SECONDS) s.severity = raw;
  }
}
