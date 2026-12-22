// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_METER_GAP_SECONDS, SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { wireLoadMeterVisibility } from '../src/core/engine/rv-sim-load-visibility';
import { RVPerfProbe } from '../src/core/engine/perf/rv-perf-probe';
import embedViewerSource from '../src/embed/rv-embed-viewer.ts?raw';

function harness(path: 'renderer' | 'raf' = 'renderer') {
  let now = 0;
  let tick: FrameRequestCallback | null = null;
  let workMs = 0;
  let renders = 0;
  let steps = 0;
  const renderer = { setAnimationLoop: (cb: FrameRequestCallback | null) => { tick = cb; } };
  if (path === 'raf') {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { tick = cb; return 1; });
  }
  const loop = new SimulationLoop(path === 'renderer' ? renderer : undefined);
  loop.stepClock = () => workMs;
  loop.onFixedUpdate = () => { workMs += 4; steps++; };
  loop.onRender = () => { renders++; };
  loop.start();
  if (path === 'renderer') tick!(0);
  return {
    loop,
    frame(seconds: number) { now += seconds * 1000; tick!(now); },
    get workMs() { return workMs; },
    addWork(ms: number) { workMs += ms; },
    get steps() { return steps; },
    get renders() { return renders; },
  };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** Check every callback so a transient false warning cannot pass unnoticed. */
function healthyFrames(h: ReturnType<typeof harness>, count: number, warmingUp = false) {
  for (let i = 0; i < count; i++) {
    h.frame(1 / 60);
    const s = h.loop.loadMeter.read();
    expect(s.active).toBe(true);
    expect(s.lostSeconds).toBe(0);
    expect(['neutral', 'ok']).toContain(s.severity);
    if (warmingUp) expect(s.severity).toBe('neutral');
  }
}

describe.each(['renderer', 'raf'] as const)('load measurement through %s ticks', path => {
  it('uses raw wall time and times every fixed update', () => {
    const h = harness(path);
    h.frame(0.2);
    expect(h.steps).toBe(6);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: true, meanStepMs: 4, speed: 1 });
    expect(h.loop.loadMeter.read().loopPace).toBeCloseTo(0.5, 10);
    expect(h.loop.loadMeter.read().lostSeconds).toBeCloseTo(0.1, 10);
    expect(h.loop.loadMeter.read().tickLoadPct).toBeCloseTo(24, 10);
    h.loop.stop();
  });

  // plan-2676: the factor scales the accumulator (x2: 0.1 s clamped wall = 0.2 s sim), the ceiling grows to
  // ceil(1 x 2) = 2 steps; the dropped sim remainder r is booked as r / 2 wall seconds AND as unreached sim
  // seconds; loopPace is already the reached factor, so realtimeFactor no longer multiplies by the speed.
  it('counts clamp plus backlog loss in wall seconds and books the unreached sim time above x1', () => {
    const h = harness(path);
    h.loop.maxSubSteps = 1;
    h.loop.speedProvider = () => 2;
    h.frame(0.2);
    const s = h.loop.loadMeter.read();
    expect(h.steps).toBe(2);
    expect(s.loopPace).toBeCloseTo(1 / 6, 10);
    expect(s.realtimeFactor).toBeCloseTo(1 / 6, 10);
    expect(s.paceRatio).toBeCloseTo((2 / 60) / (0.2 * 2), 10);
    expect(s.lostSeconds).toBeCloseTo(0.1 + (0.2 - 2 / 60) / 2, 10);
    expect(s.lostSeconds).toBeCloseTo(h.loop.lostSimSeconds, 10);
    expect(h.loop.unreachedSimSeconds).toBeCloseTo(0.2 - 2 / 60, 10);
    h.loop.resetLostTimeCounters();
    expect(s.active).toBe(false);
    expect(s.lostSeconds).toBe(0);
    h.loop.stop();
  });

  it.each(['pause', 'integration', 'hidden'])('resets for %s and skips the first resumed sample', reason => {
    const h = harness(path);
    h.frame(0.02);
    expect(h.loop.loadMeter.read().active).toBe(true);
    let hidden = false;
    h.loop.suspendMeter = () => hidden;
    if (reason === 'pause') h.loop.setPaused('test', true);
    if (reason === 'integration') h.loop.setIntegrationEnabled(false);
    if (reason === 'hidden') hidden = true;
    h.frame(2);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: false, lostSeconds: 0, severity: 'neutral' });
    // Existing counters retain their unconditional clamp accounting.
    expect(h.loop.clampedSeconds).toBeCloseTo(1.9, 10);
    if (reason !== 'hidden') expect(h.loop.pausedSeconds).toBeCloseTo(0.1, 10);
    h.loop.setPaused('test', false);
    h.loop.setIntegrationEnabled(true);
    hidden = false;
    h.frame(2);
    expect(h.loop.loadMeter.read().active).toBe(false);
    h.frame(0.02);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: true, lostSeconds: 0, severity: 'neutral' });
    h.loop.stop();
  });

  it.each([true, false])('excludes a 30 s callback gap (interruption notification: %s)', notified => {
    const h = harness(path);
    h.loop.suspendMeter = () => false;
    healthyFrames(h, 240);
    expect(h.loop.loadMeter.read().severity).toBe('ok');
    const stepsBefore = h.steps;
    if (notified) h.loop.noteInterruption();
    // No callbacks occur during the gap; the browser is already visible on return.
    h.frame(30);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0 });
    expect(h.loop.clampedSeconds).toBeCloseTo(29.9, 10);
    expect(h.loop.droppedBacklogSeconds).toBe(0);
    expect(h.loop.pausedSeconds).toBe(0);
    expect(h.steps - stepsBefore).toBe(6);
    // The gap itself is ineligible; the following callback establishes the baseline.
    h.frame(1 / 60);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0 });
    healthyFrames(h, 29, true); // Less than 0.5 s since the fresh baseline.
    healthyFrames(h, 140, true); // The old severity/hold has also been reset.
    healthyFrames(h, 80);
    expect(h.loop.loadMeter.read().severity).toBe('ok');
    expect(h.loop.clampedSeconds).toBeCloseTo(29.9, 10);
    h.loop.stop();
  });

  it('only excludes gaps strictly over the 2 s limit', () => {
    expect(MAX_METER_GAP_SECONDS).toBe(2);
    const h = harness(path);
    h.frame(MAX_METER_GAP_SECONDS);
    expect(h.loop.loadMeter.read().active).toBe(true);
    expect(h.loop.loadMeter.read().lostSeconds).toBeCloseTo(1.9, 10);
    h.frame(MAX_METER_GAP_SECONDS + 0.001);
    expect(h.loop.loadMeter.read()).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0 });
    h.loop.stop();
  });

  // Phase 2 deliberately replaces the old hidden-tab suspension expectation:
  // integration, including worker integration, determines meter activity.
  it('samples hidden integration instead of suspending the meter', () => {
    const h = harness(path);
    healthyFrames(h, 240);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      healthyFrames(h, 120);
      expect(h.loop.loadMeter.read().active).toBe(true);
    } finally { hidden.mockRestore(); h.loop.stop(); }
  });
});

describe('production load-meter visibility wiring', () => {
  function wiredHarness() {
    const h = harness();
    const abort = new AbortController();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    h.loop.suspendMeter = () => document.hidden;
    wireLoadMeterVisibility(h.loop, document, abort.signal);
    return { h, abort, hidden };
  }

  it('handles both visibility transitions even when no callback runs while hidden', () => {
    const { h, abort, hidden } = wiredHarness();
    try {
      healthyFrames(h, 240);
      const note = vi.spyOn(h.loop, 'noteInterruption');
      // Both events happen between callbacks, and the gap is too short for the guard.
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(note).toHaveBeenCalledTimes(2);
      h.frame(0.2);
      expect(h.loop.loadMeter.read()).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0 });
      expect(h.loop.clampedSeconds).toBeCloseTo(0.1, 10);
      healthyFrames(h, 29, true);
      healthyFrames(h, 220);
      expect(h.loop.loadMeter.read().severity).toBe('ok');
    } finally {
      abort.abort();
      h.loop.stop();
    }
  });

  it.each(['pagehide', 'pageshow'])('restarts the baseline on %s', event => {
    const { h, abort } = wiredHarness();
    try {
      healthyFrames(h, 240);
      window.dispatchEvent(new Event(event));
      h.frame(1 / 60);
      expect(h.loop.loadMeter.read()).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0 });
      healthyFrames(h, 29, true);
    } finally {
      abort.abort();
      h.loop.stop();
    }
  });

  it('keeps sampling at 60 Hz through blur and focus while visible', () => {
    const { h, abort } = wiredHarness();
    try {
      healthyFrames(h, 240);
      const note = vi.spyOn(h.loop, 'noteInterruption');
      for (const event of ['blur', 'focus']) {
        window.dispatchEvent(new Event(event));
        healthyFrames(h, 240);
        expect(h.loop.loadMeter.read().severity).toBe('ok');
      }
      expect(note).not.toHaveBeenCalled();
    } finally {
      abort.abort();
      h.loop.stop();
    }
  });

  it('removes all visibility and page listeners when aborted', () => {
    const { h, abort } = wiredHarness();
    try {
      healthyFrames(h, 240);
      const note = vi.spyOn(h.loop, 'noteInterruption');
      abort.abort();
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
      expect(note).not.toHaveBeenCalled();
      healthyFrames(h, 60);
      expect(h.loop.loadMeter.read().severity).toBe('ok');
    } finally {
      abort.abort();
      h.loop.stop();
    }
  });
});

it('keeps pace and work identical with and without a render cap', () => {
  const capped = harness();
  const free = harness();
  capped.loop.minFrameInterval = 1 / 30;
  for (let i = 0; i < 1440; i++) {
    capped.frame(1 / 144);
    free.frame(1 / 144);
  }
  expect(capped.steps).toBe(free.steps);
  expect(capped.renders).toBeLessThan(free.renders / 2);
  expect(capped.loop.loadMeter.read().loopPace).toBe(free.loop.loadMeter.read().loopPace);
  expect(capped.loop.loadMeter.read().meanStepMs).toBe(free.loop.loadMeter.read().meanStepMs);
  capped.loop.stop();
  free.loop.stop();
});

it('measures the outer perf-probe wrapper and restores the callback after removal', () => {
  const h = harness();
  const original = h.loop.onFixedUpdate;
  const probe = new RVPerfProbe();
  // Every probe timestamp costs 1 ms, so outer measurement must include it.
  probe.start({ loop: h.loop, now: () => { h.addWork(1); return h.workMs; }, isVisible: () => true, windowMs: 1e9 });
  expect(h.loop.onFixedUpdate).not.toBe(original);
  h.frame(0.02);
  expect(h.loop.loadMeter.read().meanStepMs).toBeGreaterThan(4);
  probe.stop();
  expect(h.loop.onFixedUpdate).toBe(original);
  h.loop.resetLostTimeCounters();
  h.frame(0.02);
  expect(h.loop.loadMeter.read().meanStepMs).toBe(4);
  h.loop.stop();
});

it('preserves the embed fixed-update wiring', () => {
  expect(embedViewerSource).toMatch(/loop\.onFixedUpdate\s*=\s*\(dt\)\s*=>\s*this\.fixedUpdate\(dt\)/);
});

// Regression: a hidden page remains measurable while worker wake-ups integrate.
it('keeps measuring hidden worker integration across visibility changes', () => {
  let wall = 10;
  const loop = new SimulationLoop({ setAnimationLoop: () => {} });
  loop.wallClock = () => wall;
  const abort = new AbortController();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  wireLoadMeterVisibility(loop, document, abort.signal);
  loop.start();
  try {
    for (let i = 0; i < 240; i++) { wall += 1 / 60; loop.tickFromClock(); }
    document.dispatchEvent(new Event('visibilitychange'));
    wall += 1 / 60; loop.tickFromClock();
    expect(loop.loadMeter.read().active).toBe(true);
    expect(loop.loadMeter.executedStepsPerSecond).toBeCloseTo(60, 0);
  } finally { abort.abort(); hidden.mockRestore(); loop.stop(); }
});
