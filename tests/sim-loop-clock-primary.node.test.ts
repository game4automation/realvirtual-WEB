// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2360 Phase 1 — the clock as the PRIMARY pace maker of `SimulationLoop`
 * (`setClockPrimary`). Every clock wake-up integrates, a rendered frame only
 * renders, a missing or failed clock falls back to frame integration at
 * `max(60, model rate)` with the accumulator remainder kept, *Keep simulating in
 * background* only decides about the hidden page, and the DES slice scale follows
 * the block's wall time.
 *
 * Node test: a fake clock source and an injected wall clock stand in for the worker.
 */

import { describe, expect, it } from 'vitest';
import {
  FRAME_TIME_CLAMP_SECONDS,
  SIM_CLOCK_STALL_SECONDS,
  SimulationLoop,
  currentBlockSubstep,
} from '../src/core/engine/rv-simulation-loop';
import type { SimClockSource } from '../src/core/engine/rv-sim-clock';
import {
  chargeBlockSlice,
  currentBlockSliceScale,
  runWallSlice,
  setClockPrimary,
  CLOCK_PRIMARY_STEP_BUDGET_MS,
} from '../src/core/engine/rv-sim-clock-primary';
import { wireLoadMeterVisibility } from '../src/core/engine/rv-sim-load-visibility';

class FakeClock implements SimClockSource {
  running = false;
  failed = false;
  intervals: (number | null)[] = [];
  start(): void { if (!this.failed) this.running = true; }
  stop(): void { this.running = false; }
  dispose(): void { this.stop(); }
  get state(): 'running' | 'failed' | 'stopped' { return this.failed ? 'failed' : this.running ? 'running' : 'stopped'; }
  setIntervalMs(ms: number | null): void { this.intervals.push(ms); }
  fail(): void { this.failed = true; this.running = false; }
}

function harness(opts: { install?: boolean; hidden?: boolean; deferFirstFrame?: boolean } = {}) {
  let wall = 1000;
  let hidden = opts.hidden === true;
  let frameCb: ((time: number) => void) | null = null;
  const renderer = { setAnimationLoop: (cb: ((time: number) => void) | null) => { frameCb = cb; } };
  const loop = new SimulationLoop(renderer);
  const clock = new FakeClock();
  let steps = 0;
  let renders = 0;
  const clockBlocks: number[] = [];
  const sliceScales: number[] = [];
  loop.wallClock = () => wall;
  loop.pageHidden = () => hidden;
  loop.onFixedUpdate = () => { steps++; sliceScales.push(currentBlockSliceScale()); };
  loop.onRender = () => { renders++; };
  loop.onClockAdvance = (n) => { clockBlocks.push(n); };
  if (opts.install !== false) loop.setClockSource(clock);
  loop.start();
  // First renderer tick = baseline. Real browsers deliver it one rAF later (deferFirstFrame).
  if (opts.deferFirstFrame !== true) frameCb!(wall * 1000);
  return {
    loop, clock, clockBlocks, sliceScales,
    get steps() { return steps; },
    get renders() { return renders; },
    get wall() { return wall; },
    setHidden(v: boolean) { hidden = v; },
    idle(seconds: number) { wall += seconds; },
    frame(seconds: number) { wall += seconds; frameCb!(wall * 1000); },
    clockTick(seconds: number) { wall += seconds; loop.tickFromClock(); },
  };
}

describe('SimulationLoop clockPrimary (plan-2360)', () => {
  it.each([[5, 3], [9, 2], [20, 1], [12, 1]])('yields after %i ms steps and books the whole remainder (%i steps)', (cost, expected) => {
    const h = harness();
    let cpu = 0, steps = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { steps++; cpu += cost; };
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.1);
    expect(CLOCK_PRIMARY_STEP_BUDGET_MS).toBe(12);
    expect(steps).toBe(expected);
    expect(h.loop.accumulatorSeconds).toBe(0);
    expect(h.loop.droppedBacklogSeconds).toBeCloseTo(0.1 - expected / 250, 9);
    expect(h.loop.lostSimSeconds + steps / 250).toBeCloseTo(0.1, 9);
    const before = steps;
    h.clockTick(0.001); // discarded work is never caught up
    expect(steps).toBe(before);
  });

  it('drops even a partial accumulator remainder when a step exhausts the budget', () => {
    const h = harness();
    let cpu = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { cpu += 20; };
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.006);
    expect(h.loop.accumulatorSeconds).toBe(0);
    expect(h.loop.droppedBacklogSeconds).toBeCloseTo(0.002, 9);
  });

  it('leaves expensive hybrid and frame blocks at their existing substep ceiling', () => {
    const h = harness();
    let cpu = 0, steps = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { steps++; cpu += 9; };
    h.frame(0.1);
    expect(steps).toBe(6);
    h.clockTick(0.2);
    expect(steps).toBe(12);
  });

  it('integrates on every clock tick while frames keep arriving', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250, wakeMs: 4 });
    expect(h.loop.clockPrimary).toBe(true);
    expect(h.loop.fixedTimeStepHz).toBe(250);
    expect(h.clock.intervals.at(-1)).toBe(4);
    const s0 = h.steps;
    for (let i = 0; i < 250; i++) {
      h.clockTick(0.004);
      if (i % 4 === 3) h.frame(0); // a frame every ~16 ms, between wake-ups
    }
    expect(h.loop.clockTicks).toBe(250);
    expect(h.loop.clockDriving).toBe(true);
    expect(h.loop.clockStatus.source).toBe('worker');
    // 1 s at 250 Hz: 250 steps (+-1 for the accumulator phase).
    expect(h.steps - s0).toBeGreaterThanOrEqual(249);
    expect(h.steps - s0).toBeLessThanOrEqual(251);
  });

  it('renders on a frame without integrating', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.004);
    const s0 = h.steps;
    const r0 = h.renders;
    for (let i = 0; i < 5; i++) { h.idle(0.004); h.loop.tickFromClock(); h.frame(0.012); }
    // Only the clock ticks integrated: 5 x 4 ms + 4 x 12 ms of frame gaps = 68 ms = 17
    // steps; each 12 ms frame gap went to the NEXT clock tick, never to the frame.
    const fromClock = h.steps - s0;
    expect(h.renders - r0).toBe(5);
    expect(h.clockBlocks.length).toBeGreaterThanOrEqual(5);
    expect(fromClock).toBeGreaterThanOrEqual(16);
    expect(fromClock).toBeLessThanOrEqual(17);
    expect(h.loop.clockDriving).toBe(true); // a frame does not hand back
  });

  it('executes 250 steps per simulated second with a 4 ms wake, one step per block', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    for (let i = 0; i < 500; i++) h.clockTick(0.004);
    expect(h.steps).toBeGreaterThanOrEqual(499);
    expect(h.steps).toBeLessThanOrEqual(501);
    expect(h.clockBlocks.every((n) => n === 1 || n === 2)).toBe(true);
    expect(h.clockBlocks.filter((n) => n === 1).length).toBeGreaterThan(480);
    expect(h.loop.lostSimSeconds).toBe(0);
  });

  it('keeps the step RATE when the browser stretches the wake to 15.6 ms (more steps per block)', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    for (let i = 0; i < 64; i++) h.clockTick(0.015625); // Edge raster: 64 wakes/s
    expect(h.steps).toBeGreaterThanOrEqual(249);
    expect(h.steps).toBeLessThanOrEqual(251);
    expect(h.clockBlocks.every((n) => n >= 3 && n <= 4)).toBe(true);
    expect(h.loop.lostSimSeconds).toBe(0);
  });

  it('falls back to frame-driven integration when the clock is unavailable (chunk not loaded)', () => {
    const h = harness({ install: false });
    setClockPrimary(h.loop, true, { stepHz: 250, fallbackHz: 60 });
    expect(h.loop.clockPrimaryRequested).toBe(true);
    expect(h.loop.clockPrimary).toBe(false);
    expect(h.loop.fixedTimeStepHz).toBe(60);
    for (let i = 0; i < 60; i++) h.frame(1 / 60);
    expect(h.steps).toBeGreaterThanOrEqual(59);
    expect(h.loop.clockStatus.source).toBe('raf');
    // The chunk arrives: the clock takes over at 250 Hz.
    h.loop.setClockSource(h.clock);
    expect(h.clock.intervals.at(-1)).toBe(4);
    expect(h.loop.clockPrimary).toBe(true);
    expect(h.loop.fixedTimeStepHz).toBe(250);
  });

  it('falls back when the worker fails mid-run: frames integrate at max(60, model rate), remainder kept', () => {
    const h = harness();
    // A 500 Hz model: the fallback keeps 500 Hz.
    h.loop.setFixedTimeStepHz(500);
    setClockPrimary(h.loop, true, { stepHz: 500 });
    h.clockTick(0.003); // 1 step of 2 ms, 1 ms remainder
    const rest = h.loop.accumulatorSeconds;
    expect(rest).toBeGreaterThan(0.0009);
    h.clock.fail();
    const s0 = h.steps;
    h.frame(0.0015); // the frame notices the failure, keeps the rate and the remainder
    expect(h.loop.clockPrimary).toBe(false);
    expect(h.loop.fixedTimeStepHz).toBe(500);
    // 1 ms remainder + 1.5 ms frame = 2.5 ms = one 500 Hz step; without the remainder: none.
    expect(h.steps - s0).toBe(1);
    for (let i = 0; i < 60; i++) h.frame(1 / 60);
    expect(h.steps - s0).toBeGreaterThanOrEqual(500);
    expect(h.loop.lostSimSeconds).toBeLessThan(1e-9);
  });

  it('a frame takes over a clock that went silent, and the clock takes back', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.004);
    const s0 = h.steps;
    h.frame(SIM_CLOCK_STALL_SECONDS * 0.5); // clock still recent: render only
    expect(h.steps).toBe(s0);
    h.frame(SIM_CLOCK_STALL_SECONDS * 0.6); // silent > stall: the frame integrates
    expect(h.steps - s0).toBe(25); // 0.11 s -> clamp 0.1 s -> 25 steps at 250 Hz
    expect(h.loop.clockStatus.source).toBe('raf');
    h.clockTick(0.004);
    expect(h.loop.clockDriving).toBe(true);
  });

  it('keeps lost-time accounting identical to the hybrid mode', () => {
    const h = harness();
    setClockPrimary(h.loop, true); // same step (60 Hz), only the driver changes
    h.clockTick(2); // a 2 s freeze
    expect(h.loop.clampedSeconds).toBeCloseTo(2 - FRAME_TIME_CLAMP_SECONDS, 9);
    expect(h.steps).toBe(6);
    const t0 = h.wall;
    const s0 = h.steps;
    h.loop.resetLostTimeCounters();
    for (let i = 0; i < 300; i++) { h.clockTick(0.004); if (i % 4 === 0) h.frame(0); }
    const wall = h.wall - t0;
    const sim = (h.steps - s0) / 60;
    expect(sim + h.loop.lostSimSeconds).toBeGreaterThan(wall - 1 / 60 - 1e-9);
    expect(sim + h.loop.lostSimSeconds).toBeLessThanOrEqual(wall + 1e-9);
  });

  it('Keep simulating in background off: the clock drives the VISIBLE page, a hidden page pauses', () => {
    const h = harness();
    h.loop.backgroundClockEnabled = false;
    setClockPrimary(h.loop, true, { stepHz: 250 });
    expect(h.clock.running).toBe(true); // the primary clock runs with the setting off
    for (let i = 0; i < 25; i++) h.clockTick(0.004);
    expect(h.steps).toBeGreaterThanOrEqual(24);
    h.setHidden(true);
    const s0 = h.steps;
    for (let i = 0; i < 50; i++) h.clockTick(0.004);
    expect(h.steps).toBe(s0);
    expect(h.loop.clockDriving).toBe(false);
    // Switched on while hidden: the clock simulates the hidden page at once.
    h.loop.backgroundClockEnabled = true;
    h.clockTick(0.004);
    for (let i = 0; i < 25; i++) h.clockTick(0.004);
    expect(h.steps - s0).toBeGreaterThanOrEqual(25);
    // And off again while hidden: paused.
    h.loop.backgroundClockEnabled = false;
    const s1 = h.steps;
    for (let i = 0; i < 25; i++) h.clockTick(0.004);
    expect(h.steps).toBe(s1);
  });

  it('Keep simulating in background on: a hidden page keeps simulating', () => {
    const h = harness({ hidden: true });
    setClockPrimary(h.loop, true, { stepHz: 250 });
    for (let i = 0; i < 250; i++) h.clockTick(0.004);
    expect(h.steps).toBeGreaterThanOrEqual(249);
  });

  it('setClockPrimary(false) returns to the hybrid clock at the fallback rate, remainder kept', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.006); // 1 step, 2 ms remainder
    expect(h.loop.accumulatorSeconds).toBeCloseTo(0.002, 9);
    setClockPrimary(h.loop, false);
    expect(h.loop.clockPrimary).toBe(false);
    expect(h.clock.intervals.at(-1)).toBeNull();
    expect(h.loop.fixedTimeStepHz).toBe(60);
    expect(h.loop.accumulatorSeconds).toBeCloseTo(0.002, 9);
    // Hybrid again: clock ticks inside the stall window do nothing.
    const t = h.loop.clockTicks;
    h.frame(1 / 60);
    h.clockTick(0.004);
    expect(h.loop.clockTicks).toBe(t);
  });

  it('banks the wall-time slice per primary block (capped at one slice) and leaves frame blocks at a full slice', () => {
    const h = harness();
    h.frame(1 / 60);
    expect(h.sliceScales.every((s) => s === 1)).toBe(true);
    setClockPrimary(h.loop, true, { stepHz: 250 });
    // One sample per BLOCK (step 0), as the DES slice reads it.
    const perBlock: number[] = [];
    h.loop.onFixedUpdate = () => { if (currentBlockSubstep() === 0) perBlock.push(currentBlockSliceScale()); };
    for (let i = 0; i < 10; i++) h.clockTick(0.004);
    // Nothing spends it: each 4 ms block adds 0.24 of a slice, up to one full slice.
    expect(perBlock.slice(0, 4).map((s) => Math.round(s * 100) / 100)).toEqual([0.24, 0.48, 0.72, 0.96]);
    expect(perBlock.slice(4).every((s) => s === 1)).toBe(true);
    expect(currentBlockSliceScale()).toBe(1); // reset after the block
    // Spending charges the bank; an overrun is debt: the next blocks get no slice.
    h.loop.onFixedUpdate = () => {
      if (currentBlockSubstep() !== 0) return;
      h.sliceScales.push(currentBlockSliceScale());
      chargeBlockSlice(2);
    };
    h.sliceScales.length = 0;
    for (let i = 0; i < 6; i++) h.clockTick(0.004);
    expect(h.sliceScales[0]).toBe(1);
    expect(h.sliceScales.slice(1, 5).every((s) => s === 0)).toBe(true);
    // Outside a primary block charging is a no-op and the slice is full.
    chargeBlockSlice(5);
    expect(currentBlockSliceScale()).toBe(1);
  });

  it('load-meter baseline: a visibility change sets it unless the clock keeps integrating across it', () => {
    const h = harness();
    const listeners = new Map<string, () => void>();
    const doc = {
      hidden: false,
      defaultView: null,
      addEventListener: (t: string, fn: () => void) => { listeners.set(t, fn); },
      removeEventListener: (t: string) => { listeners.delete(t); },
    } as unknown as Document;
    let interruptions = 0;
    const note = h.loop.noteInterruption.bind(h.loop);
    h.loop.noteInterruption = () => { interruptions++; note(); };
    const abort = new AbortController();
    wireLoadMeterVisibility(h.loop, doc, abort.signal);
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.004);
    // Clock primary and background on: integration continues, no new baseline.
    listeners.get('visibilitychange')!();
    expect(interruptions).toBe(0);
    // Background off: the hidden page will pause -> new baseline, although clockDriving is true.
    h.loop.backgroundClockEnabled = false;
    expect(h.loop.clockDriving).toBe(true);
    listeners.get('visibilitychange')!();
    expect(interruptions).toBe(1);
    abort.abort();
    expect(listeners.size).toBe(0);
  });

  it('review finding 1: a hidden page with background off is a PAUSE - nothing caught up, nothing lost', () => {
    const h = harness();
    h.loop.backgroundClockEnabled = false;
    setClockPrimary(h.loop, true, { stepHz: 250 });
    for (let i = 0; i < 25; i++) h.clockTick(0.004);
    h.loop.resetLostTimeCounters();
    h.setHidden(true);
    const s0 = h.steps;
    // 1 s hidden: clock wake-ups AND render callbacks (a browser may still deliver one).
    for (let i = 0; i < 250; i++) { h.clockTick(0.004); if (i % 50 === 49) h.frame(0); }
    expect(h.steps).toBe(s0);
    // A silent clock while hidden: frames alone must not integrate either.
    for (let i = 0; i < 3; i++) h.frame(0.15);
    expect(h.steps).toBe(s0);
    h.setHidden(false);
    // Review 2: the first callback after the return still books its gap as pause (the
    // loop cannot know when inside the gap the page came back); the next one runs.
    h.clockTick(0.004);
    expect(h.steps).toBe(s0);
    h.clockTick(0.004);
    expect(h.steps - s0).toBe(1); // only the 4 ms since the first callback after the return
    expect(h.loop.lostSimSeconds).toBeLessThan(1e-9);
    expect(h.loop.pausedSeconds).toBeCloseTo(1.454, 6);
  });

  /** Wall seconds accounted for: simulated + not yet simulated + lost + paused. */
  function accounted(h: ReturnType<typeof harness>, hz: number): number {
    return h.steps / hz + h.loop.accumulatorSeconds + h.loop.lostSimSeconds + h.loop.pausedSeconds;
  }

  for (const via of ['clock tick', 'render callback'] as const) {
    it(`review2 finding 1: a hidden pause without callbacks is booked in full on return (${via})`, () => {
      const h = harness();
      h.loop.backgroundClockEnabled = false;
      setClockPrimary(h.loop, true, { stepHz: 250 });
      for (let i = 0; i < 25; i++) h.clockTick(0.004);
      h.loop.resetLostTimeCounters();
      const t0 = h.wall;
      const s0 = h.steps;
      const a0 = h.loop.accumulatorSeconds;
      h.setHidden(true);
      h.clockTick(0.004); // one hidden wake-up
      h.idle(1); // throttled / frozen: no callback at all
      h.setHidden(false);
      if (via === 'clock tick') h.clockTick(0.004); else h.frame(0.004);
      expect(h.steps).toBe(s0); // nothing caught up
      expect(h.loop.lostSimSeconds).toBeLessThan(1e-9); // nothing lost
      expect(h.loop.pausedSeconds).toBeCloseTo(1.008, 9); // the WHOLE pause
      h.clockTick(0.004); // running again from here
      expect(h.steps - s0).toBe(1);
      const sim = (h.steps - s0) / 250 + h.loop.accumulatorSeconds - a0;
      expect(sim + h.loop.lostSimSeconds + h.loop.pausedSeconds).toBeCloseTo(h.wall - t0, 9);
    });
  }

  it('review2 finding 2: hiding keeps the accumulator remainder (60 Hz, 12 ms)', () => {
    const h = harness();
    h.loop.backgroundClockEnabled = false;
    setClockPrimary(h.loop, true, { stepHz: 60, wakeMs: 4 });
    const t0 = h.wall;
    h.clockTick(0.012);
    expect(h.loop.accumulatorSeconds).toBeCloseTo(0.012, 9);
    h.setHidden(true);
    h.clockTick(0.004);
    h.frame(0.004);
    expect(h.loop.accumulatorSeconds).toBeCloseTo(0.012, 9);
    h.setHidden(false);
    h.clockTick(0.004); // return: the pause is booked, the remainder stays
    const s0 = h.steps;
    h.clockTick(0.005); // 12 + 5 ms >= 16.67 ms: one step
    expect(h.steps - s0).toBe(1);
    expect(accounted(h, 60)).toBeCloseTo(h.wall - t0, 9);
  });

  it('review finding 3: a late first renderer callback does not move the clock baseline (also after stop/start)', () => {
    const h = harness({ deferFirstFrame: true });
    setClockPrimary(h.loop, true, { stepHz: 250 });
    const budget = () => h.steps * 0.004 + h.loop.accumulatorSeconds + h.loop.lostSimSeconds;
    h.clockTick(0.004); // clock at 4 ms
    h.frame(0.002); // FIRST renderer callback at 6 ms
    h.clockTick(0.002); // clock at 8 ms
    expect(budget()).toBeCloseTo(0.008, 9);
    h.loop.stop();
    h.idle(1);
    const before = budget();
    h.loop.start(); // the renderer's first callback comes late again
    h.clockTick(0.004);
    h.frame(0.002);
    h.clockTick(0.002);
    expect(budget() - before).toBeCloseTo(0.008, 9);
  });

  /** One second of 4 ms primary-clock wake-ups at `stepHz` with a DES-FastForward-like
   *  consumer on step 0 of each block; returns the main-thread ms it spent. A batch of
   *  `n` events costs `n * eventMs` (2000 events = one full batch). */
  function desWallMs(stepHz: number, eventMs: number): number {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz, wakeMs: 4 });
    let cpu = 0;
    const now = () => cpu;
    const batch = (n: number) => { cpu += n * eventMs; return true; };
    h.loop.onFixedUpdate = () => {
      if (currentBlockSubstep() !== 0) return;
      runWallSlice(12, 2000, now, batch); // what des-runner's standalone FastForward runs
    };
    for (let i = 0; i < 250; i++) h.clockTick(0.004);
    return cpu;
  }

  it('review finding 4: blocks without a step keep their slice budget (60/100/250 Hz add up to 60 slices)', () => {
    for (const hz of [60, 100, 250]) {
      const ms = desWallMs(hz, 0.00002); // fine-grained work: the deadline is the limit
      expect(ms, `${hz} Hz`).toBeGreaterThan(0.9 * 720);
      expect(ms, `${hz} Hz`).toBeLessThanOrEqual(720 + 1);
    }
  });

  it('review finding 2: the wall-time budget holds across blocks even when one batch outlasts a block slice', () => {
    for (const hz of [250, 100, 60]) {
      const ms = desWallMs(hz, 0.002); // 4 ms per full 2000-event batch
      expect(ms, `${hz} Hz`).toBeLessThanOrEqual(720 + 4);
      expect(ms, `${hz} Hz`).toBeGreaterThan(0.85 * 720);
    }
  });

  it('reports the request, the state and the cadence in clockStatus', () => {
    const h = harness();
    expect(h.loop.clockStatus).toMatchObject({ clockPrimary: false, clockPrimaryRequested: false, wakeIntervalMs: null });
    setClockPrimary(h.loop, true, { stepHz: 250 });
    expect(h.loop.clockStatus).toMatchObject({ clockPrimary: true, clockPrimaryRequested: true, targetHz: 250 });
  });
});

// plan-2676 F2: two separate budgets. The clock-primary safety budget holds at every factor (x1 above is
// unchanged); the acceleration budget (same 12 ms) applies only to frame/hybrid blocks and only above x1.
describe('SimulationLoop time scale and the two budgets (plan-2676 F2)', () => {
  it('keeps the primary budget at x4 (the acceleration budget never doubles it) and books unreached sim time', () => {
    const h = harness();
    let cpu = 0, steps = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { steps++; cpu += 5; };
    h.loop.speedProvider = () => 4;
    setClockPrimary(h.loop, true, { stepHz: 250 });
    h.clockTick(0.1); // 0.4 s sim requested
    expect(steps).toBe(3); // 5 + 5 + 5 >= 12 ms: the primary yields, as at x1
    expect(h.loop.accumulatorSeconds).toBe(0);
    expect(h.loop.unreachedSimSeconds).toBeCloseTo(0.4 - 3 / 250, 9);
    expect(h.loop.droppedBacklogSeconds).toBeCloseTo((0.4 - 3 / 250) / 4, 9);
    expect(h.loop.requestedSimSeconds).toBeCloseTo(steps / 250 + h.loop.unreachedSimSeconds, 9);
  });

  it('applies the acceleration budget to frame blocks only above x1; x1 keeps the ceiling', () => {
    const h = harness();
    let cpu = 0, steps = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { steps++; cpu += 9; };
    h.frame(0.1); // x1: the old ceiling, no budget (6 x 9 ms = 54 ms)
    expect(steps).toBe(6);
    expect(h.loop.unreachedSimSeconds).toBe(0);
    h.loop.speedProvider = () => 4;
    h.frame(0.1); // x4: 0.4 s sim, ceiling 24, budget 12 ms -> 2 steps (9 + 9)
    expect(steps).toBe(8);
    expect(h.loop.unreachedSimSeconds).toBeCloseTo(0.4 - 2 / 60, 9);
  });

  it('at x1 books exactly the pre-plan-2676 wall backlog (bit-identical) and no unreached time', () => {
    const a = harness(), b = harness();
    b.loop.speedProvider = () => 1;
    for (const h of [a, b]) {
      h.loop.maxSubSteps = 2;
      h.frame(0.1); h.frame(0.037); h.frame(1 / 60); h.frame(0.25);
    }
    expect(b.steps).toBe(a.steps);
    expect(b.loop.droppedBacklogSeconds).toBe(a.loop.droppedBacklogSeconds);
    expect(b.loop.clampedSeconds).toBe(a.loop.clampedSeconds);
    expect(b.loop.accumulatorSeconds).toBe(a.loop.accumulatorSeconds);
    expect(b.loop.unreachedSimSeconds).toBe(0);
  });
});
