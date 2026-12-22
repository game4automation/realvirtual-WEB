// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2360 Phase 1 (gate finding 6, measured in Phase 0 M4): a step-rate change in
 * the RUNNING loop keeps the accumulator remainder. `setFixedTimeStepHz` (for the
 * stopped simulation) drops it unbooked; `switchFixedTimeStepHz` must not — neither
 * on a manual change, on a downgrade (250 -> 100 -> 60) nor on a clock failure.
 * Invariant over every run: simulated + lost + remainder == wall time.
 */

import { describe, expect, it } from 'vitest';
import { SUBSTEP_WINDOW_SECONDS, SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import type { SimClockSource } from '../src/core/engine/rv-sim-clock';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';

class FakeClock implements SimClockSource {
  running = false;
  failed = false;
  start(): void { if (!this.failed) this.running = true; }
  stop(): void { this.running = false; }
  dispose(): void { this.stop(); }
  get state(): 'running' | 'failed' | 'stopped' { return this.failed ? 'failed' : this.running ? 'running' : 'stopped'; }
}

function harness() {
  let wall = 500;
  let frameCb: ((time: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: (cb) => { frameCb = cb; } });
  const clock = new FakeClock();
  let simSeconds = 0;
  loop.wallClock = () => wall;
  loop.onFixedUpdate = (dt) => { simSeconds += dt; };
  loop.setClockSource(clock);
  loop.start();
  frameCb!(wall * 1000);
  const t0 = wall;
  return {
    loop, clock,
    get sim() { return simSeconds; },
    get elapsed() { return wall - t0; },
    clockTick(s: number) { wall += s; loop.tickFromClock(); },
    frame(s: number) { wall += s; frameCb!(wall * 1000); },
    /** simulated + lost + remainder - wall: 0 when nothing vanished. */
    balance() { return simSeconds + loop.lostSimSeconds + loop.accumulatorSeconds - (wall - t0); },
  };
}

describe('step-rate change in the running loop keeps the accumulator remainder', () => {
  it('switchFixedTimeStepHz keeps the remainder; setFixedTimeStepHz (stopped API) still clears it', () => {
    const h = harness();
    h.frame(0.025); // 60 Hz: 1 step, 8.33 ms remainder
    const rest = h.loop.accumulatorSeconds;
    expect(rest).toBeGreaterThan(0.008);
    expect(h.loop.switchFixedTimeStepHz(250)).toBe(true);
    expect(h.loop.accumulatorSeconds).toBe(rest);
    expect(h.loop.maxSubSteps).toBe(25);
    expect(h.loop.switchFixedTimeStepHz(0)).toBe(false);
    expect(h.loop.switchFixedTimeStepHz(Number.NaN)).toBe(false);
    h.loop.setFixedTimeStepHz(60);
    expect(h.loop.accumulatorSeconds).toBe(0);
  });

  it('manual change 60 -> 250 -> 100 -> 60 loses no time', () => {
    const h = harness();
    setClockPrimary(h.loop, true);
    const rates = [250, 100, 60, 250];
    for (const hz of rates) {
      for (let i = 0; i < 37; i++) h.clockTick(0.0047); // a cadence that never divides the step
      h.loop.switchFixedTimeStepHz(hz);
      expect(Math.abs(h.balance())).toBeLessThan(1e-9);
    }
    expect(h.loop.lostSimSeconds).toBe(0);
  });

  it('a downgrade through setClockPrimary keeps the remainder', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250 });
    for (let i = 0; i < 100; i++) h.clockTick(0.0047);
    setClockPrimary(h.loop, true, { stepHz: 100 });
    expect(h.loop.fixedTimeStepHz).toBe(100);
    for (let i = 0; i < 100; i++) h.clockTick(0.0047);
    setClockPrimary(h.loop, true, { stepHz: 60 });
    for (let i = 0; i < 100; i++) h.clockTick(0.0047);
    expect(Math.abs(h.balance())).toBeLessThan(1e-9);
    expect(h.loop.lostSimSeconds).toBe(0);
  });

  it('a clock failure (fallback to frames) keeps the remainder', () => {
    const h = harness();
    setClockPrimary(h.loop, true, { stepHz: 250, fallbackHz: 60 });
    for (let i = 0; i < 50; i++) h.clockTick(0.0047);
    const rest = h.loop.accumulatorSeconds;
    h.clock.failed = true;
    h.clock.running = false;
    h.frame(0); // the frame notices the failure; no time passes
    expect(h.loop.fixedTimeStepHz).toBe(60);
    expect(h.loop.accumulatorSeconds).toBe(rest);
    for (let i = 0; i < 60; i++) h.frame(1 / 60);
    expect(Math.abs(h.balance())).toBeLessThan(1e-9);
    expect(h.loop.lostSimSeconds).toBe(0);
  });

  it('what cannot be kept is booked, never dropped silently', () => {
    const h = harness();
    // Force an oversized remainder through the backdoor of a test: the switch caps
    // it at the block window and books the rest as dropped backlog.
    (h.loop as unknown as { accumulator: number }).accumulator = SUBSTEP_WINDOW_SECONDS + 0.05;
    const before = h.loop.droppedBacklogSeconds;
    h.loop.switchFixedTimeStepHz(250);
    expect(h.loop.accumulatorSeconds).toBeCloseTo(SUBSTEP_WINDOW_SECONDS, 12);
    expect(h.loop.droppedBacklogSeconds - before).toBeCloseTo(0.05, 12);
  });
});
