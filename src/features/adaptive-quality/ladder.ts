// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

export const BUDGET_MS = 33;
export const RECOVER_MS = 19.8;
export const MIN_SAMPLES = 10;
export const WINDOW_MS = 2000;
export const DOWN_HOLD_MS = 2000;
export const UP_HOLD_MS = 10000;
export const LOCK_MS = 2000;
export const BOUND_IGNORE_MS = 5000;
export const GAP_MS = 500;
export const TICK_MS = 250;
export const CAP_INTERVAL_S = 1 / 15;
export const MAX_LEVEL = 3;

/** Effective quality without this owner. */
export interface LeverBase {
  reflection: boolean;
  ao: boolean;
  frameIntervalS: number;
}

export interface Contribution {
  reflection?: false;
  ao?: false;
  frameIntervalS?: number;
}

export type LeverName = 'reflection' | 'ao' | 'frameIntervalS';

export function isEffective(level: number, base: LeverBase): boolean {
  switch (level) {
    case 1: return base.reflection;
    case 2: return base.ao;
    case 3: return base.frameIntervalS < CAP_INTERVAL_S - 1e-9;
    default: return false;
  }
}

export function contributionFor(level: number, base: LeverBase, out: Contribution = {}): Contribution {
  if (level >= 1 && isEffective(1, base)) out.reflection = false;
  else delete out.reflection;
  if (level >= 2 && isEffective(2, base)) out.ao = false;
  else delete out.ao;
  if (level >= 3 && isEffective(3, base)) out.frameIntervalS = CAP_INTERVAL_S;
  else delete out.frameIntervalS;
  return out;
}

const LABELS: Record<LeverName, string> = {
  reflection: 'reflection off', ao: 'AO off', frameIntervalS: '15 fps cap',
};
const IDS: Record<LeverName, string> = {
  reflection: 'reflection:off', ao: 'ao:off', frameIntervalS: 'fps:15',
};

export function leverNames(level: number, base: LeverBase): LeverName[] {
  return Object.keys(contributionFor(level, base)) as LeverName[];
}

export function leverLabels(level: number, base: LeverBase): string[] {
  return leverNames(level, base).map(name => LABELS[name]);
}

export function leverIds(level: number, base: LeverBase): string[] {
  return leverNames(level, base).map(name => IDS[name]);
}

function highestEffective(level: number, base: LeverBase): number {
  while (level > 0 && !isEffective(level, base)) level--;
  return level;
}

const CAPACITY = 512;

export class AdaptiveLadder {
  level = 0;
  trigger: 'render-time' | 'render-bound' | null = null;

  private readonly times = new Float64Array(CAPACITY);
  private readonly cpu = new Float64Array(CAPACITY);
  private readonly scratch = new Float64Array(CAPACITY);
  // Cache the views too, so selecting the prefix to sort allocates nothing on a tick.
  private readonly prefixes = Array.from({ length: CAPACITY + 1 }, (_, n) => this.scratch.subarray(0, n));
  private written = 0;
  private lastSampleMs = -Infinity;
  private lastTickMs = 0;
  private lockedUntil = 0;
  private boundFrom = 0;
  private downSince: number | null = null;
  private upSince: number | null = null;
  private suspended = false;

  addSample(tMs: number, cpuMs: number): void {
    if (this.suspended) return;
    if (tMs - this.lastSampleMs > GAP_MS) this.clearHolds();
    const i = this.written++ % CAPACITY;
    this.times[i] = this.lastSampleMs = tMs;
    this.cpu[i] = cpuMs;
  }

  markOverrun(): void {
    this.clearHolds();
  }

  private clearHolds(): void {
    this.downSince = this.upSince = null;
  }

  private readWindow(nowMs: number, copy: boolean): number {
    const limit = Math.min(this.written, CAPACITY);
    let n = 0;
    for (; n < limit; n++) {
      const i = (this.written - 1 - n) % CAPACITY;
      if (this.times[i] <= nowMs - WINDOW_MS) break;
      if (copy) this.scratch[n] = this.cpu[i];
    }
    return n;
  }

  samples(nowMs: number): number {
    return this.readWindow(nowMs, false);
  }

  p95(nowMs: number): number | null {
    const n = this.readWindow(nowMs, true);
    if (n < MIN_SAMPLES) return null;
    return this.prefixes[n].sort()[Math.ceil(n * 0.95) - 1];
  }

  evaluate(nowMs: number, renderBound: boolean, base: LeverBase): number {
    this.lastTickMs = nowMs;
    if (this.suspended || nowMs < this.lockedUntil) return this.level;
    if (nowMs - this.lastSampleMs > GAP_MS) {
      this.clearHolds();
      return this.level;
    }

    const p95 = this.p95(nowMs);
    const slow = p95 !== null && p95 > BUDGET_MS;
    const overloaded = slow || (renderBound && nowMs >= this.boundFrom);
    const recovering = !overloaded && p95 !== null && p95 < RECOVER_MS;
    this.downSince = overloaded ? this.downSince ?? nowMs : null;
    this.upSince = recovering ? this.upSince ?? nowMs : null;

    if (this.downSince !== null && nowMs - this.downSince >= DOWN_HOLD_MS) {
      for (let next = this.level + 1; next <= MAX_LEVEL; next++) {
        if (!isEffective(next, base)) continue;
        this.trigger = slow ? 'render-time' : 'render-bound';
        return this.change(next, nowMs);
      }
    }
    if (this.level > 0 && this.upSince !== null && nowMs - this.upSince >= UP_HOLD_MS) {
      return this.change(highestEffective(this.level - 1, base), nowMs);
    }
    return this.level;
  }

  /** A rebase that changes level starts a fresh generation with the usual lock. */
  rebase(base: LeverBase, nowMs = Math.max(this.lastTickMs, this.lastSampleMs)): number {
    const next = highestEffective(this.level, base);
    return next === this.level ? next : this.change(next, nowMs);
  }

  private change(level: number, nowMs: number): number {
    this.level = level;
    if (level === 0) this.trigger = null;
    this.startGeneration(nowMs);
    this.lockedUntil = nowMs + LOCK_MS;
    return level;
  }

  suspend(): void {
    this.suspended = true;
  }

  resume(nowMs: number): void {
    this.suspended = false;
    this.startGeneration(nowMs);
  }

  reset(nowMs: number): void {
    this.level = 0;
    this.trigger = null;
    this.resume(nowMs);
    // At initial activation there is no previous level in the render-bound diagnostic.
    this.boundFrom = nowMs;
  }

  private startGeneration(nowMs: number): void {
    this.written = 0;
    this.lastSampleMs = -Infinity;
    this.lastTickMs = this.lockedUntil = nowMs;
    this.boundFrom = nowMs + BOUND_IGNORE_MS;
    this.clearHolds();
  }
}
