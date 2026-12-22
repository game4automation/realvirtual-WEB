// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sim-clock-primary — the background clock as the PRIMARY pace maker of a
 * {@link SimulationLoop} (plan-2360). Realtime is opt-in, so this module is loaded on
 * demand like `rv-sim-clock`: the loop knows only its type and, while a controller is
 * attached, calls {@link ClockPrimary.refresh} and the block bracket
 * {@link ClockPrimary.openBlock} / {@link ClockPrimary.closeBlock}.
 *
 * While in force, every clock wake-up integrates (no stall condition, its own wake
 * interval, e.g. 4 ms) and a rendered frame only renders. Both still share the loop's
 * one `advanceAccumulator` and `lastTime`, so the lost-time accounting is the hybrid
 * one. Without a working clock source (chunk not loaded, worker failed) the request is
 * not in force: rendered frames integrate at the fallback rate; a frame also takes over
 * a clock that went silent for `SIM_CLOCK_STALL_SECONDS`. Every rate change keeps the
 * accumulator remainder (`switchFixedTimeStepHz`). *Keep simulating in background*
 * keeps its meaning: off = the clock drives the VISIBLE page, a hidden page pauses.
 *
 * Wall-time slice budget (review findings 2 and 4): work budgeted per WALL time — the
 * DES FastForward slice — gets one full slice per 60 Hz frame of wall time, however the
 * clock cuts that time into blocks. Every primary block adds its share to a bank (capped
 * at one full slice, so blocks without a fixed update keep their budget); the slice work
 * charges what it really spent (an overrun becomes debt the next blocks repay, and a
 * block whose bank is used up does no slice work). Blocks driven by rendered frames and
 * steps outside a loop block keep a full slice, unchanged: {@link runWallSlice} is then
 * exactly the pre-plan-2360 loop.
 */

import { SIM_STEP_BUDGET_MS, type SimulationLoop } from './rv-simulation-loop';

/** Default wake interval in ms the loop asks its clock for while the clock is primary. */
export const CLOCK_PRIMARY_DEFAULT_WAKE_MS = 4;

/** Default per-block budget and minimum for an adaptive block. */
export const CLOCK_PRIMARY_STEP_BUDGET_MS = SIM_STEP_BUDGET_MS;

/** Wall time (s) worth one full slice: one 60 Hz frame. */
export const BLOCK_SLICE_REFERENCE_SECONDS = 1 / 60;

/** Smallest batch of a scaled slice: the deadline is checked at least this often. */
export const MIN_SLICE_BATCH = 64;

/** Options of {@link setClockPrimary}. */
export interface ClockPrimaryOptions {
  /** Step rate (Hz) while the clock is primary; omitted = keep the current step. */
  stepHz?: number;
  /** Step rate (Hz) while the clock is unavailable (rendered frames integrate);
   *  omitted = the step rate before the switch (the model rate). */
  fallbackHz?: number;
  /** Wake interval (ms) asked from the clock source; default {@link CLOCK_PRIMARY_DEFAULT_WAKE_MS}. */
  wakeMs?: number;
  /** Allow step work to use up to 75% of the clamped wall gap through x1. */
  adaptiveBudget?: boolean;
}

function validHz(hz: number | undefined): hz is number {
  return typeof hz === 'number' && Number.isFinite(hz) && hz > 0;
}

// Module state of the current block (all loops run on the main thread; each primary
// block opens and closes it around its own steps).
let sliceScale = 1;
let sliceOpen = false;
let sliceUsed = 0;

/** Share of a full wall-time slice the current block may spend, 0..1. 1 outside a
 *  primary-clock block. 0 = the budget is used up: do no slice work in this block. */
export function currentBlockSliceScale(): number { return sliceScale; }

/** Charge wall time spent on slice work, in full slices. No-op outside a primary block. */
export function chargeBlockSlice(slices: number): void {
  if (sliceOpen && slices > 0) sliceUsed += slices;
}

/**
 * Run batched slice work for the current block: `step(batch)` until it returns false or
 * the block's deadline (`sliceMs` x {@link currentBlockSliceScale}) passed. A scaled
 * slice uses a proportionally smaller batch (at least {@link MIN_SLICE_BATCH}) so one
 * batch cannot outlast it by much, and charges what it spent. Outside a primary block:
 * deadline `sliceMs`, batch `fullBatch`, no extra clock read — the loop as before.
 */
export function runWallSlice(sliceMs: number, fullBatch: number, now: () => number,
  step: (batch: number) => boolean): void {
  const scale = sliceScale;
  if (!(scale > 0)) return;
  const start = now();
  const deadline = start + sliceMs * scale;
  const batch = scale < 1 ? Math.max(MIN_SLICE_BATCH, Math.ceil(fullBatch * scale)) : fullBatch;
  try {
    while (step(batch) && now() < deadline) { /* next batch */ }
  } finally {
    if (sliceOpen) chargeBlockSlice((now() - start) / sliceMs);
  }
}

/** The clock-primary request of one loop (attached with {@link setClockPrimary}). */
export class ClockPrimary {
  stepHz: number;
  fallbackHz: number;
  wakeMs = CLOCK_PRIMARY_DEFAULT_WAKE_MS;
  /** Unspent wall-time budget in full slices (<= 1; negative = debt). */
  private bank = 0;
  adaptiveBudget = false;
  private budgetMs = CLOCK_PRIMARY_STEP_BUDGET_MS;
  budgetReached = false;
  private budgetReachedAt = -Infinity;

  /** Called after each complete step; never interrupts the signal/consumer order. */
  shouldYield(stepMs: number): boolean {
    if (stepMs < this.budgetMs) return false;
    this.budgetReached = true;
    this.budgetReachedAt = this.loop.wallClock() * 1000;
    return true;
  }

  /** Whether a block exhausted its step budget in the last second. */
  budgetOverloaded(nowMs: number): boolean { return nowMs - this.budgetReachedAt < 1000; }

  constructor(private readonly loop: SimulationLoop) {
    const hz = loop.fixedTimeStepHz;
    this.stepHz = hz;
    this.fallbackHz = hz;
  }

  /** Bring the loop's effective state in line with the source; switch the rate on a
   *  change (remainder kept). Called per rendered frame: no allocation. */
  refresh(): void {
    const loop = this.loop;
    const src = loop.clockSource;
    const active = src !== null && src.state !== 'failed' && (!loop.isRunning || src.running);
    if (active === loop.clockPrimary) return;
    loop.markClockPrimaryActive(active);
    this.bank = 0;
    const hz = active ? this.stepHz : this.fallbackHz;
    if (hz !== loop.fixedTimeStepHz) loop.switchFixedTimeStepHz(hz);
  }

  /** The loop has already clamped frameTime in wall seconds, before applying scale. */
  openBlock(frameTime: number, scale: number): void {
    this.budgetReached = false;
    this.budgetMs = this.adaptiveBudget && scale <= 1
      ? Math.max(CLOCK_PRIMARY_STEP_BUDGET_MS, frameTime * 1000 * 0.75)
      : CLOCK_PRIMARY_STEP_BUDGET_MS;
    const b = this.bank + frameTime / BLOCK_SLICE_REFERENCE_SECONDS;
    this.bank = b < 1 ? b : 1;
    sliceScale = this.bank > 0 ? this.bank : 0;
    sliceUsed = 0;
    sliceOpen = true;
  }

  /** The block ended: deduct what its slice work spent. */
  closeBlock(): void {
    this.bank -= sliceUsed;
    sliceScale = 1;
    sliceUsed = 0;
    sliceOpen = false;
  }
}

/**
 * Make the background clock the PRIMARY pace maker of `loop` (or return to the hybrid
 * clock with `enabled = false`, at the fallback rate). Options of a repeated call
 * replace the previous ones; a new step rate applies at once, remainder kept.
 */
export function setClockPrimary(loop: SimulationLoop, enabled: boolean, options: ClockPrimaryOptions = {}): void {
  const current = loop.clockPrimaryController;
  if (!enabled) {
    if (current === null) return;
    loop.clockSource?.setIntervalMs?.(null);
    loop.attachClockPrimary(null);
    if (current.fallbackHz !== loop.fixedTimeStepHz) loop.switchFixedTimeStepHz(current.fallbackHz);
    return;
  }
  const c = current ?? new ClockPrimary(loop);
  c.adaptiveBudget = options.adaptiveBudget === true;
  if (validHz(options.stepHz)) c.stepHz = options.stepHz;
  if (validHz(options.fallbackHz)) c.fallbackHz = options.fallbackHz;
  c.wakeMs = validHz(options.wakeMs) ? options.wakeMs : CLOCK_PRIMARY_DEFAULT_WAKE_MS;
  loop.clockSource?.setIntervalMs?.(c.wakeMs);
  loop.attachClockPrimary(c);
  const hz = loop.clockPrimary ? c.stepHz : c.fallbackHz;
  if (hz !== loop.fixedTimeStepHz) loop.switchFixedTimeStepHz(hz);
}
