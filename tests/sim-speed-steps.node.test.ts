// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 9.1 — the simulation speed factor is MORE fixed steps per frame, never longer ones.
 *
 * Driven through the real accumulator (`SimulationLoop`, renderer path) and the production
 * provider the viewer boot wires (`loopTimeScaleProvider`, rv-viewer-boot.ts; the boot passes
 * `_kernel?.desControl() != null`, never the creating `simulationKernel` getter): every sim second
 * has 60 steps at factor 0.5, 1 and 4; sim time / wall time follows the factor up to the
 * acceleration budget; the counters obey the conservation rule; overload shows as reached <
 * requested; a pause resumes without catching up; DES keeps the loop at x1 (D6).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_FIXED_STEP_HZ, SIM_STEP_BUDGET_MS, SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { loopTimeScaleProvider, setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { RVDelay, RVSerialContainer } from '../src/core/engine/rv-logic-step';

const DT = 1 / DEFAULT_FIXED_STEP_HZ;

function harness(opts: { stepMs?: number; des?: boolean } = {}) {
  let wall = 1000;
  let cpu = 0;
  let frameCb: ((time: number) => void) | null = null;
  let desActive = opts.des === true;
  const loop = new SimulationLoop({ setAnimationLoop: (cb) => { frameCb = cb as (time: number) => void; } });
  loop.wallClock = () => wall;
  loop.stepClock = () => cpu;
  loop.speedProvider = loopTimeScaleProvider(() => desActive);
  let steps = 0;
  let simTime = 0;
  loop.onFixedUpdate = (dt) => { steps++; simTime += dt; cpu += opts.stepMs ?? 0; };
  loop.start();
  frameCb!(wall * 1000); // baseline frame
  return {
    loop,
    get steps() { return steps; },
    get simTime() { return simTime; },
    setDes(on: boolean) { desActive = on; },
    /** `seconds` of wall time as 60 Hz frames. */
    run(seconds: number) {
      const frames = Math.round(seconds * 60);
      for (let i = 0; i < frames; i++) { wall += 1 / 60; frameCb!(wall * 1000); }
    },
  };
}

afterEach(() => setDriveSpeedOverride(1));

describe('speed factor = more fixed steps (plan-2676 F1)', () => {
  it.each([0.5, 1, 4])('runs 60 nominal steps per sim second at factor %s, sim time / wall time = factor', factor => {
    setDriveSpeedOverride(factor);
    const h = harness();
    const steps: number[] = [];
    h.loop.onFixedUpdate = (dt) => { steps.push(dt); };
    h.run(10);
    expect(steps.every(dt => dt === DT)).toBe(true);
    const sim = steps.length * DT;
    expect(steps.length / sim).toBeCloseTo(60, 9);
    expect(sim / 10).toBeCloseTo(factor, 1);
    expect(h.loop.timeScale).toBe(factor);
    expect(h.loop.unreachedSimSeconds).toBe(0);
  });

  it('obeys the conservation rule: requested = executed steps x dt + kept remainder + unreached', () => {
    setDriveSpeedOverride(20);
    const h = harness({ stepMs: 1 }); // 12 steps per block fit the budget, 20 are asked for
    h.run(3);
    const executed = h.loop.executedSteps * DT;
    expect(h.loop.unreachedSimSeconds).toBeGreaterThan(0);
    expect(h.loop.requestedSimSeconds).toBeCloseTo(executed + h.loop.accumulatorSeconds + h.loop.unreachedSimSeconds, 9);
    // wall seconds: what is not reached is booked r / N, never as a sim-second loss
    expect(h.loop.droppedBacklogSeconds).toBeCloseTo(h.loop.unreachedSimSeconds / 20, 9);
  });

  it('caps the work by the acceleration budget: reached < requested, visible in the load meter', () => {
    setDriveSpeedOverride(20);
    const h = harness({ stepMs: 2 });
    h.run(6);
    const perFrame = Math.ceil(SIM_STEP_BUDGET_MS / 2); // 6 steps of 2 ms reach 12 ms
    expect(h.steps).toBeLessThanOrEqual(perFrame * 6 * 60);
    const s = h.loop.loadMeter.read();
    expect(s.speed).toBe(20);
    expect(s.loopPace).toBeCloseTo(perFrame, 1); // reached factor
    expect(s.realtimeFactor).toBe(s.loopPace); // no double counting
    expect(s.paceRatio).toBeCloseTo(perFrame / 20, 2);
    expect(s.severity).toBe('critical');
    expect(h.loop.unreachedSimSeconds).toBeGreaterThan(0);
  });

  it('a healthy x4 reads ok: health is reached / requested, not the raw pace', () => {
    setDriveSpeedOverride(4);
    const h = harness({ stepMs: 0.5 });
    h.run(6);
    const s = h.loop.loadMeter.read();
    expect(s.loopPace).toBeCloseTo(4, 1);
    expect(s.paceRatio).toBeCloseTo(1, 2);
    expect(s.severity).toBe('ok');
  });

  it('pauses and resumes without catching up, at any factor', () => {
    setDriveSpeedOverride(4);
    const h = harness();
    h.run(1);
    const before = h.steps;
    h.loop.setPaused('test', true);
    h.run(2);
    expect(h.steps).toBe(before);
    h.loop.setPaused('test', false);
    h.run(1 / 60);
    expect(h.steps - before).toBeLessThanOrEqual(4);
    expect(h.loop.unreachedSimSeconds).toBe(0);
  });

  it('factor 0 runs no step; the requested factor comes back on the next block', () => {
    setDriveSpeedOverride(0);
    const h = harness();
    h.run(1);
    expect(h.steps).toBe(0);
    setDriveSpeedOverride(1);
    h.run(1);
    expect(h.steps).toBeGreaterThanOrEqual(59);
    expect(h.steps).toBeLessThanOrEqual(61);
  });
});

describe('LogicStep cycle statistics run on sim time (plan-2676 2.1, 9.2 logic side)', () => {
  it.each([0.5, 1, 4])('a SerialContainer cycle of a 0.5 s Delay reads the same sim seconds at factor %s', factor => {
    setDriveSpeedOverride(factor);
    const h = harness();
    const container = new RVSerialContainer([new RVDelay(0.5)], true);
    container.start();
    h.loop.onFixedUpdate = (dt) => container.fixedUpdate(dt);
    h.run(8 / factor); // about 8 cycles whatever the factor
    expect(container.completedCycles).toBeGreaterThanOrEqual(7);
    // 30 nominal steps of 1/60 s (plus at most one for the float sum), never 0.5 / factor
    expect(container.minCycleTime).toBeGreaterThanOrEqual(0.5 - 1e-9);
    expect(container.maxCycleTime).toBeLessThanOrEqual(0.5 + DT + 1e-9);
  });
});

describe('DES keeps the loop at x1 (plan-2676 D6, 9.6 loop side)', () => {
  it('continuous x4 -> DES -> continuous: DES runs at x1 whatever the factor, then x4 is back', () => {
    setDriveSpeedOverride(4);
    const h = harness();
    h.run(2);
    const continuous = h.steps;
    expect(continuous / 2).toBeCloseTo(240, -1);
    h.setDes(true);
    h.run(2);
    const des = h.steps - continuous;
    expect(des / 2).toBeCloseTo(60, -1);
    expect(h.loop.timeScale).toBe(1);
    setDriveSpeedOverride(20); // the toolbar factor does not reach the loop while DES is active
    h.run(1);
    expect((h.steps - continuous - des)).toBeCloseTo(60, -1);
    setDriveSpeedOverride(4);
    h.setDes(false);
    const back = h.steps;
    h.run(2);
    expect((h.steps - back) / 2).toBeCloseTo(240, -1);
    expect(h.loop.timeScale).toBe(4);
  });
});

describe('x1 is bit-identical to the unscaled loop', () => {
  it('irregular frames give the same steps, accumulator and lost-time counters as a loop without a provider', () => {
    const frames = [0.016, 0.0171, 0.033, 0.25, 0.0005, 1 / 60, 0.104, 0.05];
    const run = (wire: boolean) => {
      let wall = 1000, cb: ((t: number) => void) | null = null, steps = 0;
      const loop = new SimulationLoop({ setAnimationLoop: (f) => { cb = f as (t: number) => void; } });
      loop.wallClock = () => wall;
      loop.stepClock = () => 0;
      if (wire) loop.speedProvider = loopTimeScaleProvider(() => false);
      loop.onFixedUpdate = () => { steps++; };
      loop.start(); cb!(wall * 1000);
      for (let r = 0; r < 20; r++) for (const f of frames) { wall += f; cb!(wall * 1000); }
      return { steps, acc: loop.accumulatorSeconds, lost: loop.lostSimSeconds, clamped: loop.clampedSeconds, unreached: loop.unreachedSimSeconds };
    };
    expect(run(true)).toEqual(run(false));
  });
});
