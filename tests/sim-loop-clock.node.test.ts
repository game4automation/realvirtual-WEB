// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 1 — the hybrid simulation clock of `SimulationLoop`.
 *
 * Rendered frames (rAF / `setAnimationLoop`) drive the loop while they arrive;
 * a background clock tick integrates only after `SIM_CLOCK_STALL_SECONDS`
 * without a frame, never renders, and hands back on the next frame. Both share
 * `lastTime` (never moving backwards) and one accumulator.
 *
 * Node test: a fake clock source and an injected wall clock stand in for the
 * worker; rAF times use the same base (wall seconds * 1000), as in a browser.
 */

import { describe, expect, it } from 'vitest';
import {
  FRAME_TIME_CLAMP_SECONDS,
  SIM_CLOCK_STALL_SECONDS,
  SimulationLoop,
} from '../src/core/engine/rv-simulation-loop';
import type { SimClockSource } from '../src/core/engine/rv-sim-clock';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';

const STEP = 1 / 60;

class FakeClock implements SimClockSource {
  running = false;
  starts = 0;
  stops = 0;
  disposed = false;
  start(): void { if (!this.running) { this.running = true; this.starts++; } }
  stop(): void { if (this.running) { this.running = false; this.stops++; } }
  dispose(): void { this.stop(); this.disposed = true; }
}

function harness(opts: { firstFrame?: boolean } = {}) {
  let wall = 1000; // seconds; arbitrary non-zero origin
  let frameCb: ((time: number) => void) | null = null;
  const renderer = { setAnimationLoop: (cb: ((time: number) => void) | null) => { frameCb = cb; } };
  const loop = new SimulationLoop(renderer);
  const clock = new FakeClock();
  let steps = 0;
  let renders = 0;
  const clockBlocks: number[] = [];
  loop.wallClock = () => wall;
  loop.onFixedUpdate = () => { steps++; };
  loop.onRender = () => { renders++; };
  loop.onClockAdvance = (n) => { clockBlocks.push(n); };
  loop.setClockSource(clock);
  loop.start();
  const h = {
    loop,
    clock,
    clockBlocks,
    get steps() { return steps; },
    get renders() { return renders; },
    get wall() { return wall; },
    /** Advance wall time without any callback (rAF paused). */
    idle(seconds: number) { wall += seconds; },
    /** A rendered frame `seconds` after the previous wall time; frame time = wall. */
    frame(seconds: number) { wall += seconds; frameCb!(wall * 1000); },
    /** A rendered frame whose rAF time lags the wall clock by `lagSeconds`. */
    frameLagging(seconds: number, lagSeconds: number) { wall += seconds; frameCb!((wall - lagSeconds) * 1000); },
    /** A worker wake-up `seconds` after the previous wall time. */
    clockTick(seconds: number) { wall += seconds; loop.tickFromClock(); },
  };
  if (opts.firstFrame !== false) h.frame(0); // first renderer tick = baseline
  return h;
}

describe('SimulationLoop hybrid clock (plan-2330)', () => {
  it('starts and stops the clock source with the loop', () => {
    const h = harness();
    expect(h.clock.running).toBe(true);
    h.loop.stop();
    expect(h.clock.running).toBe(false);
    h.loop.start();
    expect(h.clock.running).toBe(true);
    expect(h.clock.starts).toBe(2);
    h.loop.setClockSource(null);
    expect(h.clock.running).toBe(false);
    expect(h.clock.disposed).toBe(false); // the creator disposes, not the loop
  });

  it('rAF active: clock ticks have no effect', () => {
    const h = harness();
    for (let i = 0; i < 60; i++) {
      h.frame(STEP);
      h.clockTick(0.004); // worker wakes between frames
    }
    expect(h.loop.clockTicks).toBe(0);
    expect(h.loop.clockDriving).toBe(false);
    expect(h.clockBlocks).toEqual([]);
    // 60 frames of 1/60 s + 60 * 4 ms of clock gaps (counted by the next frame).
    expect(h.steps).toBeGreaterThanOrEqual(73);
    expect(h.steps).toBeLessThanOrEqual(75);
  });

  it('stall > StallMs: the clock drives, without onRender, and refreshes via onClockAdvance', () => {
    const h = harness();
    h.frame(STEP);
    const rendersBefore = h.renders;
    const stepsBefore = h.steps;
    // Inside the stall window: nothing happens.
    h.clockTick(SIM_CLOCK_STALL_SECONDS * 0.9);
    expect(h.steps).toBe(stepsBefore);
    expect(h.loop.clockDriving).toBe(false);
    // Past the threshold the clock takes over.
    h.clockTick(SIM_CLOCK_STALL_SECONDS * 0.2);
    expect(h.loop.clockDriving).toBe(true);
    expect(h.steps).toBe(stepsBefore + 6); // 0.11 s -> clamp 0.1 s -> 6 steps
    for (let i = 0; i < 120; i++) h.clockTick(0.016);
    expect(h.renders).toBe(rendersBefore); // never renders
    expect(h.clockBlocks.length).toBeGreaterThan(100);
    expect(h.clockBlocks.every((n) => n >= 1 && n <= h.loop.maxSubSteps)).toBe(true);
    // 120 * 16 ms = 1.92 s -> 115 steps (+-1 for the accumulator phase).
    expect(h.steps - stepsBefore - 6).toBeGreaterThanOrEqual(114);
    expect(h.steps - stepsBefore - 6).toBeLessThanOrEqual(116);
    expect(h.loop.lostSimSeconds).toBeLessThan(0.02); // only the hand-over overshoot
  });

  it('hands back on the next rendered frame', () => {
    const h = harness();
    h.idle(0.2);
    h.clockTick(0);
    expect(h.loop.clockDriving).toBe(true);
    h.frame(STEP);
    expect(h.loop.clockDriving).toBe(false);
    const ticks = h.loop.clockTicks;
    h.clockTick(0.016);
    h.clockTick(0.016);
    expect(h.loop.clockTicks).toBe(ticks); // rAF owns the loop again
  });

  it('no double step: a second call at the same instant integrates nothing', () => {
    const h = harness();
    h.idle(0.5);
    h.clockTick(0);
    const after = h.steps;
    h.clockTick(0);
    h.loop.tickFromClock();
    expect(h.steps).toBe(after);
    // A frame at the very same instant (rAF time == wall) adds nothing either.
    h.frame(0);
    expect(h.steps).toBe(after);
  });

  it('negative raw dt at hand-back is clamped to 0 and never counted twice', () => {
    const h = harness();
    h.idle(0.3);
    h.clockTick(0); // lastTime = wall
    const stepsAtHandover = h.steps;
    // rAF frame start lies 5 ms BEFORE the clock tick's performance.now().
    h.frameLagging(0, 0.005);
    expect(h.steps).toBe(stepsAtHandover);
    // The next frame lies one STEP after the clock tick. At an absolute time base
    // (~1000 s) the raw dt comes out a few 1e-14 s short of STEP, so this single
    // frame integrates 0 or 1 step; the remainder stays in the accumulator.
    const sim0 = h.steps;
    const t0 = h.wall;
    h.frame(STEP);
    expect(h.steps - sim0).toBeGreaterThanOrEqual(0);
    expect(h.steps - sim0).toBeLessThanOrEqual(1);
    // Two more frames: elapsed = 3 * STEP - 2.5 ms -> exactly 2 steps. Had the
    // lagging frame moved lastTime back (5 ms counted twice) it would be 3.
    h.frame(STEP);
    h.frame(STEP - 0.0025);
    expect(h.steps - sim0).toBe(2);
    const simDt = (h.steps - sim0) * STEP;
    const wallDt = h.wall - t0;
    expect(simDt).toBeGreaterThan(wallDt - STEP - 1e-9); // nothing lost beyond one step remainder
    expect(simDt).toBeLessThanOrEqual(wallDt + 1e-9);   // nothing integrated twice
    expect(h.loop.lostSimSeconds).toBeLessThan(0.21); // 0.3 s gap -> 0.2 s clamp loss, nothing negative
  });

  it('start() sets the baseline: a clock tick before the first frame neither counts 0..now nor fires early', () => {
    const h = harness({ firstFrame: false });
    h.clockTick(0.05);
    expect(h.steps).toBe(0); // before the stall threshold after start
    h.clockTick(0.06); // 0.11 s after start, no frame ever came (page opened hidden)
    expect(h.steps).toBe(6);
    expect(h.loop.clampedSeconds).toBeCloseTo(0.11 - FRAME_TIME_CLAMP_SECONDS, 9);
    for (let i = 0; i < 60; i++) h.clockTick(STEP);
    const stepsHidden = h.steps;
    // First frame after the clock drove: zero frame, baseline never moves back.
    h.frameLagging(0.001, 0.003);
    expect(h.steps).toBe(stepsHidden);
    expect(h.renders).toBe(1);
  });

  it('keeps maxSubSteps at 6 for 60 Hz and the 0.1 s clamp in the clock path', () => {
    const h = harness();
    expect(h.loop.fixedTimeStep).toBeCloseTo(STEP, 12);
    expect(h.loop.maxSubSteps).toBe(6);
    h.idle(2);
    h.clockTick(0); // a freeze-sized gap: no catch-up burst
    expect(h.steps).toBe(6);
    expect(h.loop.clampedSeconds).toBeCloseTo(1.9, 9);
  });

  it('a paused simulation is not stepped by clock ticks (paused time is booked)', () => {
    const h = harness();
    h.loop.setPaused('user', true);
    h.idle(0.2);
    for (let i = 0; i < 10; i++) h.clockTick(0.016);
    expect(h.steps).toBe(0);
    expect(h.clockBlocks).toEqual([]);
    expect(h.loop.pausedSeconds).toBeGreaterThan(0.2);
    h.loop.setPaused('user', false);
    h.clockTick(0.016);
    expect(h.steps).toBeLessThanOrEqual(1); // no catch-up after release
  });

  it('detached runtime (integration off) is not stepped by clock ticks', () => {
    const h = harness();
    h.loop.setIntegrationEnabled(false);
    h.idle(0.2);
    for (let i = 0; i < 10; i++) h.clockTick(0.016);
    expect(h.steps).toBe(0);
  });

  it('a stopped loop ignores clock ticks (capture owns stepping)', () => {
    const h = harness();
    h.loop.stop();
    h.idle(0.5);
    h.loop.tickFromClock();
    expect(h.steps).toBe(0);
    expect(h.loop.clockTicks).toBe(0);
  });

  it('plan-2360: without setClockPrimary the hybrid clock is unchanged (60 Hz, no interval request)', () => {
    const h = harness();
    const asked: (number | null)[] = [];
    (h.clock as FakeClock & { setIntervalMs(ms: number | null): void }).setIntervalMs = (ms) => { asked.push(ms); };
    expect(h.loop.clockPrimary).toBe(false);
    expect(h.loop.clockPrimaryRequested).toBe(false);
    h.loop.backgroundClockEnabled = false;
    h.loop.backgroundClockEnabled = true;
    for (let i = 0; i < 30; i++) h.frame(STEP);
    expect(asked).toEqual([]);
    expect(h.loop.fixedTimeStepHz).toBe(60);
    expect(h.loop.clockStatus).toMatchObject({ source: 'raf', clockPrimary: false, wakeIntervalMs: null });
    // setClockPrimary(false) without a prior request is a no-op.
    setClockPrimary(h.loop, false);
    expect(asked).toEqual([]);
    expect(h.loop.fixedTimeStepHz).toBe(60);
  });

  it('total simulated time over a mixed run equals wall time minus the reported losses', () => {
    const h = harness();
    const t0 = h.wall;
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 30; i++) h.frame(STEP);          // visible
      h.idle(0.1);                                            // rAF stops
      for (let i = 0; i < 60; i++) h.clockTick(0.016);       // worker drives
      h.frame(STEP);                                          // back
    }
    const wall = h.wall - t0;
    const sim = h.steps * STEP;
    // Simulated + lost + the accumulator remainder (< 1 step) == wall time.
    expect(sim + h.loop.lostSimSeconds).toBeGreaterThan(wall - STEP - 1e-9);
    expect(sim + h.loop.lostSimSeconds).toBeLessThanOrEqual(wall + 1e-9);
    // Each hand-over loses at most one clock interval to the clamp.
    expect(h.loop.lostSimSeconds).toBeLessThan(5 * 0.02);
  });
});
