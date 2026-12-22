// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { createSimClock, SimClockHub, type SimClockWorkerPort } from '../src/core/engine/rv-sim-clock';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';
import { SimLoadMeter } from '../src/core/engine/rv-sim-load-meter';
import {
  readSimRealtimeClockStatus, RealtimeStepLadder, REALTIME_MONITOR_MS, SIM_REALTIME_CADENCE_CODE, wireSimRealtime,
} from '../src/core/engine/rv-sim-realtime';
import { applyConnectPerformanceFromHealth, resetConnectPerformance } from '../src/core/hmi/connect-performance';
import { resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { formatSimLoadTipValues, simLoadTipValues } from '../src/plugins/sim-controller/sim-load-format';

vi.mock('../src/core/hmi/connect-store', () => ({
  getConnectSnapshot: () => ({ state: 'connected', gatewayUnreachable: false, serverUrl: 'http://localhost:5100' }),
  subscribeConnectStore: () => () => {},
}));

let now = 0;
const cleanup: Array<() => void> = [];
beforeEach(() => {
  now = 0;
  // No timer runs inside a synchronous block. All three clocks see the same fractional ms.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  resetConnectPerformance();
  resetConnectDocumentLease();
  resetProblemsForTests();
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetConnectPerformance();
  resetConnectDocumentLease();
  resetProblemsForTests();
});

function harness(realtime = true) {
  let callback: ((time: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop(cb) { callback = cb; } });
  let generation = 0;
  const port: SimClockWorkerPort = {
    onmessage: null, onerror: null, terminate() {},
    postMessage(command) { if (command.type === 'start') generation = command.gen; },
  };
  const hub = new SimClockHub(() => port);
  let collecting = false;
  const clock = createSimClock(() => { if (!collecting) loop.tickFromClock(); }, hub);
  loop.setClockSource(clock);
  loop.wallClock = () => performance.now() / 1000;
  loop.stepClock = () => performance.now();
  loop.start();
  const render = () => callback!(now);
  render(); // consume the renderer's baseline callback
  const cost = { step: 8.5, end: 0, render: 0 };
  loop.onFixedUpdate = () => { now += cost.step; };
  loop.onBlockEnd = () => { now += cost.end; };
  loop.onRender = () => { now += cost.render; };
  if (realtime) applyConnectPerformanceFromHealth('Realtime');
  const binding = realtime ? wireSimRealtime({ loop, currentModelRoot: {}, on: () => () => {} }, () => true) : null;
  cleanup.push(() => { binding?.dispose(); loop.stop(); clock.dispose(); hub.dispose(); });

  const wake = (age = 0) => port.onmessage!({ data: [generation, performance.timeOrigin + now - age] });
  // Deliver one loop wake per burst so the observer always sees the complete ratio.
  // All 100 messages pass through the real age filter in the same hub bucket.
  function burst(dropped: number) {
    collecting = true;
    for (let i = 0; i < 99; i++) wake(i < dropped ? 11 : 0);
    collecting = false;
    wake();
  }
  let lastWake = 0;
  let maxGap = 0;
  function cycle(renderMs: number) {
    maxGap = Math.max(maxGap, now - lastWake);
    lastWake = now;
    wake();
    cost.render = renderMs;
    render();
  }
  function reachFloor(renderMs: number) {
    const rates = [loop.fixedTimeStepHz];
    while (loop.fixedTimeStepHz !== 60 && now < 15_000) {
      cycle(renderMs);
      if (loop.fixedTimeStepHz !== rates.at(-1)) rates.push(loop.fixedTimeStepHz);
    }
    expect(rates).toEqual([250, 100, 60]);
    expect(loop.clockPrimary).toBe(true);
  }
  return { loop, clock, hub, cost, wake, burst, render, cycle, reachFloor, get maxGap() { return maxGap; } };
}

describe('9.1 feedback at 8.5 ms/step', () => {
  it('9.1a (green on main) descends from a cold start through 250, 100 and 60 Hz', () => {
    harness().reachFloor(45);
  });

  it('9.1b (red on main) sustains 57 steps/s before fallback could mask the loss at R = 45 ms', () => {
    const h = harness();
    h.reachFloor(45);
    const start = now, steps = h.loop.executedSteps;
    while (now - start < 4000) h.cycle(45);
    expect(h.loop.clockPrimary).toBe(true);
    expect((h.loop.executedSteps - steps) * 1000 / (now - start)).toBeGreaterThanOrEqual(57);
  });

  it('9.1b/9.4e control reproduces <40 steps/s and fallback after 5–7 s with the old budget', () => {
    const h = harness();
    h.reachFloor(45);
    const observe = vi.spyOn(RealtimeStepLadder.prototype, 'observe');
    const start = now, steps = h.loop.executedSteps;
    let critical = -1;
    while (h.loop.clockPrimary && now - start < 10_000) {
      // Keep the 12 ms control even when the floor warning reapplies the rate.
      setClockPrimary(h.loop, true, { stepHz: 60 });
      const calls = observe.mock.calls.length;
      h.cycle(45);
      if (observe.mock.calls.length === calls) continue;
      const [sample, at] = observe.mock.calls[calls];
      if (sample.paceRatio >= 0.8) critical = -1;
      else if (critical < 0) critical = at;
    }
    expect(critical).toBeGreaterThanOrEqual(start);
    expect(h.loop.clockPrimary).toBe(false);
    expect(readSimRealtimeClockStatus(h.loop).downgradeReason).toBe('overload-fallback');
    const elapsed = observe.mock.calls.at(-1)![1] - critical;
    expect(elapsed).toBeGreaterThanOrEqual(5000);
    expect(elapsed).toBeLessThanOrEqual(7000);
    expect((h.loop.executedSteps - steps) * 1000 / (now - start)).toBeLessThan(40);
    expect(h.maxGap).toBeLessThanOrEqual(45 + 84);
  });

  it.each([45, 50, 80])('9.1c (red on main) stays primary for 30 s at R = %i ms', renderMs => {
    const h = harness();
    h.reachFloor(renderMs);
    const start = now, clamped = h.loop.clampedSeconds;
    while (now - start < 30_000 && h.loop.clockPrimary) h.cycle(renderMs);
    expect(h.loop.clockPrimary).toBe(true);
    expect(h.maxGap).toBeLessThanOrEqual(renderMs + 84);
    const status = readSimRealtimeClockStatus(h.loop);
    expect(status.downgradeReason).toBe('overload');
    if (renderMs === 80) {
      expect(status.executedStepsPerSecond).toBeGreaterThanOrEqual(44);
      expect(status.executedStepsPerSecond).toBeLessThanOrEqual(48);
      expect(status.clampedSeconds).toBeGreaterThan(clamped);
    } else {
      expect(status.executedStepsPerSecond).toBeGreaterThanOrEqual(57);
      expect(status.realtimeFactor).toBeGreaterThanOrEqual(0.95);
    }
  });
});

describe('9.2 block budget', () => {
  it.each([49, 51, 74, 75, 90])('bounds CPU at %i percent load, including the last whole step', load => {
    const h = harness(false);
    setClockPrimary(h.loop, true, { stepHz: 60, adaptiveBudget: true });
    h.cost.step = load / 6;
    let last = 0;
    for (let i = 0; i < 80; i++) {
      now += 45;
      const start = now;
      const budget = Math.max(12, 0.75 * Math.min(now - last, 100));
      last = now;
      h.wake();
      expect(now - start).toBeLessThanOrEqual(budget + h.cost.step + 1e-9);
      expect(now - start).toBeLessThan(100);
      const steps = h.loop.executedSteps;
      h.render();
      expect(h.loop.executedSteps).toBe(steps);
    }
    expect(h.loop.executedSteps).toBeGreaterThan(160);
  });

  it('uses the current gap and actual work on a jump from 8.5 to 20 ms', () => {
    const h = harness();
    now += 40;
    h.wake();
    expect(h.loop.executedSteps).toBe(4); // 30 ms, crossed at 34
    expect(h.loop.accumulatorSeconds).toBe(0);
    h.cost.step = 20;
    now += 80; // 114 ms since the last wake, capped at 100
    const start = now;
    h.wake();
    expect(now - start).toBe(80);
    expect(h.loop.clockPrimaryController?.budgetReached).toBe(true);
    expect(h.loop.accumulatorSeconds).toBe(0);
    expect(h.loop.clampedSeconds).toBeCloseTo(0.014, 9);
  });

  it.each([1, 4])('green on main: 12 ms without opt-in or above x1 (x%i)', speed => {
    const h = harness(speed === 4);
    if (speed === 1) setClockPrimary(h.loop, true, { stepHz: 250 });
    h.loop.speedProvider = () => speed;
    h.cost.step = 4;
    now += 100;
    h.wake();
    expect(h.loop.executedSteps).toBe(3);
    expect(h.loop.accumulatorSeconds).toBe(0);
    expect(h.loop.droppedBacklogSeconds).toBeCloseTo(0.1 - 3 / 250 / speed, 9);
  });

  it('keeps the minimum for a short gap and adapts again after switching down from x4', () => {
    const h = harness();
    h.cost.step = 5;
    let speed = 4;
    h.loop.speedProvider = () => speed;
    now += 100;
    h.wake();
    speed = 1;
    h.wake(); // gap 15 ms, 12 ms minimum
    expect(h.loop.executedSteps).toBe(6);
    now += 86;
    h.wake(); // 101 ms clamps to 100 ms, exactly 15 steps at the 75 ms limit
    expect(h.loop.executedSteps).toBe(21);
  });
});

describe('9.2 floor decision (light, valid loads at low pace are red on main)', () => {
  it.each([
    { load: 49, pace: 0.6, budget: false, fallback: false },
    { load: 51, pace: 0.6, budget: false, fallback: false },
    { load: 74, pace: 0.6, budget: false, fallback: false },
    { load: 75, pace: 0.6, budget: false, fallback: true },
    { load: 90, pace: 0.6, budget: false, fallback: true },
    { load: 75, pace: 1.0, budget: false, fallback: false },
    { load: 50, pace: 0.6, budget: true, fallback: true },
  ])('load $load%, pace $pace, budget reached $budget', ({ load, pace, budget, fallback }) => {
    const ladder = new RealtimeStepLadder(250); // already at the model floor
    const meter = new SimLoadMeter();
    meter.record(1, 100, load * 4, 1, 0, true, 1 / 250);
    const sample = meter.read();
    sample.paceRatio = pace;
    expect(sample.tickLoadPct).toBeCloseTo(load, 9);
    for (now = 0; now <= 5000; now += 250) {
      sample.sampleAtMs = now;
      ladder.observe(sample, now, 0, budget);
      if (now < 5000) expect(ladder.fallback).toBe(false);
    }
    expect(ladder.floorOverloaded).toBe(pace < 0.95);
    expect(ladder.fallback).toBe(fallback);
  });

  it.each([[0.999, 2], [1, 0]])('retains the old fallback with %f s of samples at %f ms/step', (span, cost) => {
    const ladder = new RealtimeStepLadder(250);
    const meter = new SimLoadMeter();
    meter.record(span, 100, cost * 100, 1, 0, true, 1 / 250);
    for (now = 0; now <= 5000; now += 250) {
      meter.read().sampleAtMs = now;
      ladder.observe(meter.read(), now);
    }
    expect(ladder.fallback).toBe(true);
  });
});

describe('9.4 renderer handover', () => {
  it.each([[20, 21, 4], [34, 0, 3], [80, 21, 1]])(
    'red on main: %i ms steps plus %i ms block-end work never let the renderer integrate again', (step, end, count) => {
      const h = harness();
      h.cost.step = step;
      h.cost.end = end;
      now += 100;
      h.wake();
      expect(h.loop.executedSteps).toBe(count);
      expect(now - 100).toBe(count * step + end);
      h.render();
      expect(h.loop.executedSteps).toBe(count);
      expect(h.loop.clockDriving).toBe(true);
    });

  it('9.4c (green on main) hands a silent source to the renderer, then back', () => {
    const h = harness();
    now += 4;
    h.wake();
    const before = h.loop.executedSteps;
    now += 101;
    h.render();
    expect(h.loop.executedSteps).toBeGreaterThan(before);
    expect(h.loop.clockStatus.source).toBe('raf');
    now += 4;
    h.wake();
    expect(h.loop.clockDriving).toBe(true);
  });
});

describe('9.4d real hub under render pressure', () => {
  it.each([20, 21])('discards exactly %i percent of ticks in every window at the floor', dropped => {
    const h = harness();
    h.reachFloor(80);
    const start = now;
    let windows = 0;
    while (now - start < 12_000 && h.loop.clockPrimary) {
      h.burst(dropped);
      if (now - start > 1000) {
        expect(h.hub.staleTickRatio()).toBe(dropped / 100);
        windows++;
      }
      h.render();
    }
    expect(windows).toBeGreaterThan(20);
    expect(h.loop.loadMeter.read().paceRatio).toBeLessThan(0.8);
    expect(h.loop.loadMeter.read().tickLoadPct).toBeLessThan(75);
    expect(h.loop.clockPrimary).toBe(dropped === 20);
    expect(readSimRealtimeClockStatus(h.loop).downgradeReason).toBe(dropped === 20 ? 'overload' : 'overload-fallback');
  });

  it('keeps the primary clock through a CONNECT watchdog handover and recovery', () => {
    const h = harness();
    h.clock.setConnectTickEnabled!(true);
    h.cost.step = 0;
    now += 4;
    h.hub.receiveConnectTick(1, performance.timeOrigin + now);
    expect(h.loop.clockStatus.source).toBe('connect-tick');
    now += 45;
    expect(h.clock.source).toBe('worker');
    h.wake();
    expect(h.loop.clockStatus).toMatchObject({ clockPrimary: true, source: 'worker' });
    now += 4;
    h.hub.receiveConnectTick(2, performance.timeOrigin + now);
    expect(h.loop.clockStatus).toMatchObject({ clockPrimary: true, source: 'connect-tick' });
  });
});

describe('9.2 renderBound diagnosis (red on main)', () => {
  const hint = 'Rendering is holding back the simulation clock. Turn off Reflection or choose Fast to reach real time.';

  it('detects late CONNECT wakes even when the watchdog keeps restarting the hub measurement', () => {
    const h = harness();
    h.reachFloor(45);
    h.clock.setConnectTickEnabled!(true);
    const start = now;
    let seq = 0;
    while (now - start < 8000) {
      h.hub.receiveConnectTick(++seq, performance.timeOrigin + now);
      h.render(); // still 45 ms per frame, plus 8.5 ms per step
      if (now - start < 5000) expect(h.loop.loadMeter.read().renderBound).toBe(false);
    }
    expect(h.loop.loadMeter.read().tickLoadPct).toBeCloseTo(51, 9);
    expect(h.hub.staleTicksDropped).toBe(0);
    expect(readSimRealtimeClockStatus(h.loop)).toMatchObject({
      clockPrimary: true, achievedWakeHz: null, renderBound: true,
    });
    expect(getProblems().find(p => p.code === SIM_REALTIME_CADENCE_CODE)?.title).toBe(hint);
  });

  it.each(['renderer takeover', '75 percent load'])('clears the hint on the next poll after %s', reason => {
    const h = harness();
    h.reachFloor(45);
    const start = now;
    while (now - start < 8000) h.cycle(45);
    const sample = h.loop.loadMeter.read();
    expect(readSimRealtimeClockStatus(h.loop).renderBound).toBe(true);
    expect(sample.renderHint).toBe(hint);
    if (reason === 'renderer takeover') {
      now += h.loop.stallSeconds * 1000 + 1;
      h.render();
      expect(h.loop.clockStatus).toMatchObject({ source: 'raf', clockPrimary: true });
      expect(sample.tickLoadPct).toBeCloseTo(51, 9);
    } else {
      // Isolate the load threshold between block observations while the clock still drives.
      expect(h.loop.clockDriving).toBe(true);
      sample.meanStepMs = sample.fixedStepMs * 0.75;
      sample.tickLoadPct = 75;
    }
    expect(h.loop.loadMeter.isFresh(now)).toBe(true);
    vi.advanceTimersByTime(REALTIME_MONITOR_MS);
    expect(readSimRealtimeClockStatus(h.loop).renderBound).toBe(false);
    expect(sample.renderHint).toBeUndefined();
    expect(getProblems().some(p => p.code === SIM_REALTIME_CADENCE_CODE)).toBe(false);
  });

  it('keeps the diagnosis continuously at 51 percent load through 40 s of 50 ms frames', () => {
    const h = harness();
    h.reachFloor(50);
    const start = now;
    let active = false;
    while (now - start < 40_000) {
      h.cycle(50);
      const sample = h.loop.loadMeter.read();
      expect(sample.tickLoadPct).toBeCloseTo(51, 9);
      if (active || now - start >= 8000) {
        expect(readSimRealtimeClockStatus(h.loop).renderBound, `at ${sample.sampleAtMs} ms`).toBe(true);
      }
      active = sample.renderBound === true;
    }
  });

  it('replaces the latched warning after five seconds even at full pace, then clears on recovery', () => {
    const h = harness();
    now = 1;
    h.wake(); // Establish primary ownership without executing a step before the synthetic samples.
    let hz = 125; // exactly twice the requested 4 ms interval
    h.clock.wakeCadence = () => ({ intervalMs: 4, achievedHz: hz, held: hz >= 200 });
    const warning = () => getProblems().find(problem => problem.code === SIM_REALTIME_CADENCE_CODE);
    const read = () => readSimRealtimeClockStatus(h.loop);
    function observe(load = 50) {
      h.loop.loadMeter.record(0.25, 62.5, 2.5 * load, 1, 0, true, 1 / 250);
      h.loop.onClockAdvance!(1);
      now += 250;
    }
    while (now < 5750) observe(); // first full second of samples at 750 ms
    expect(read().renderBound).toBe(false);
    expect(warning()?.title).toContain('125 wakes/s');
    observe();
    expect(read().renderBound).toBe(true);
    expect(warning()?.title).toBe(hint);
    const tip = simLoadTipValues(h.loop.loadMeter.read(), now, false)!;
    expect(tip.renderBound).toBe(true);
    expect(formatSimLoadTipValues(tip).warning).toBe(hint);
    hz = 126;
    observe();
    expect(read().renderBound).toBe(false);
    expect(warning()?.title).toContain('126 wakes/s');
    hz = 125;
    for (let i = 0; i <= 20; i++) observe();
    expect(read().renderBound).toBe(true);
    observe(400); // even the decayed load now exceeds 75%
    expect(read().renderBound).toBe(false);
    expect(warning()?.title).toContain('125 wakes/s');
    hz = 250;
    observe();
    expect(warning()).toBeUndefined();
  });

  it('retires the diagnosis on pause and does not carry its hold across a restart', () => {
    const h = harness();
    h.reachFloor(45);
    const start = now;
    while (now - start < 10_000) h.cycle(45);
    expect(readSimRealtimeClockStatus(h.loop).renderBound).toBe(true);
    h.loop.setPaused('test', true);
    h.loop.onClockAdvance!(1);
    expect(readSimRealtimeClockStatus(h.loop).renderBound).toBe(false);
    expect(getProblems().some(p => p.code === SIM_REALTIME_CADENCE_CODE)).toBe(false);
    h.loop.setPaused('test', false);
    h.cycle(45);
    expect(readSimRealtimeClockStatus(h.loop).renderBound).toBe(false);
  });
});
