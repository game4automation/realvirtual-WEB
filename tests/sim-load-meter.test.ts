// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { HOLD_SECONDS, SimLoadMeter, TAU_SECONDS } from '../src/core/engine/rv-sim-load-meter';

const STEP = 1 / 60;

/** plan-2676: at factor `speed` the loop runs `speed` steps per 60 Hz frame; `pace` = reached / requested. */
function steady(meter: SimLoadMeter, seconds: number, pace = 1, load = 25, speed = 1) {
  const steps = pace * speed;
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    meter.record(STEP, steps, steps * STEP * 1000 * load / 100, speed, 0, true, STEP);
  }
}

describe('SimLoadMeter', () => {
  it.each([30, 60, 144])('measures callback-independent pace at %i Hz, including zero-step frames', hz => {
    const meter = new SimLoadMeter(() => 100);
    let accumulator = 0;
    let zeroFrames = 0;
    for (let i = 0; i < hz * 12; i++) {
      accumulator += 1 / hz;
      const steps = Math.floor((accumulator + 1e-12) / STEP);
      accumulator -= steps * STEP;
      if (!steps) zeroFrames++;
      meter.record(1 / hz, steps, steps * 4, 1, 0, true, STEP);
    }
    const s = meter.read();
    expect(s.loopPace).toBeCloseTo(1, 2);
    expect(s.meanStepMs).toBeCloseTo(4, 10);
    expect(s.tickLoadPct).toBeCloseTo(24, 10);
    expect(s.severity).toBe('ok');
    if (hz === 144) expect(zeroFrames).toBeGreaterThan(0);
  });

  // plan-2676 T4: health is reached / requested; realtimeFactor is the reached factor (no x speed).
  it.each([0.5, 1, 2])('judges speed %s by reached / requested, healthy and overloaded', speed => {
    const meter = new SimLoadMeter();
    steady(meter, 5, 1, 25, speed);
    expect(meter.read().realtimeFactor).toBeCloseTo(speed, 10);
    expect(meter.read().loopPace).toBeCloseTo(speed, 10);
    expect(meter.read().paceRatio).toBeCloseTo(1, 10);
    expect(meter.read().severity).toBe('ok');
    meter.reset();
    steady(meter, 5, 0.5, 120, speed);
    expect(meter.read().realtimeFactor).toBeCloseTo(speed * 0.5, 10);
    expect(meter.read().paceRatio).toBeCloseTo(0.5, 10);
    expect(meter.read().severity).toBe('critical');
  });

  it('uses exponentially decaying sums, raw wall time and cumulative active loss', () => {
    const m = new SimLoadMeter();
    m.record(0.2, 6, 24, 2, 0.1, true, STEP);
    expect(m.read().loopPace).toBeCloseTo(0.5, 12);
    expect(m.read().realtimeFactor).toBeCloseTo(0.5, 12); // plan-2676: reached, no x speed
    expect(m.read().paceRatio).toBeCloseTo(0.25, 12); // reached 0.5 of requested 2
    m.record(0.1, 6, 12, 2, 0.02, true, STEP);
    const d = Math.exp(-0.1 / TAU_SECONDS);
    expect(m.read().wallSec).toBeCloseTo(0.2 * d + 0.1, 12);
    expect(m.read().simSec).toBeCloseTo(0.1 * d + 0.1, 12);
    expect(m.read().meanStepMs).toBeCloseTo((24 * d + 12) / (6 * d + 6), 12);
    expect(m.read().lostSeconds).toBeCloseTo(0.12, 12);
  });

  it('warms up neutral and requires three seconds of the same candidate', () => {
    const m = new SimLoadMeter();
    steady(m, 0.4);
    expect(m.read().severity).toBe('neutral');
    steady(m, 2.5);
    expect(m.read().severity).toBe('neutral');
    steady(m, 0.2);
    expect(m.read().severity).toBe('ok');
  });

  it('keeps severity through an isolated spike and requires sustained recovery', () => {
    const m = new SimLoadMeter();
    steady(m, 5);
    m.record(0.2, 0, 0, 1, 0.2, true, STEP);
    expect(m.read().loopPace).toBeLessThan(0.95);
    expect(m.read().severity).toBe('ok');
    steady(m, 1);
    expect(m.read().severity).toBe('ok');
    steady(m, 12, 0.5, 120);
    expect(m.read().severity).toBe('critical');
    steady(m, 1);
    expect(m.read().severity).toBe('critical');
    steady(m, 12);
    expect(m.read().severity).toBe('ok');
  });

  it('does not accumulate hold time across alternating candidates', () => {
    const m = new SimLoadMeter();
    // Long samples make the smoothed raw candidate alternate unambiguously.
    for (let i = 0; i < 12; i++) {
      m.record(2, i % 2 ? 180 : 0, 0, 1, 0, true, STEP);
      expect(m.read().severity).toBe('neutral');
    }
  });

  it.each([
    [0.951, 84, 'ok'], [0.95, 0, 'ok'], [0.949, 0, 'warn'],
    [0.801, 0, 'warn'], [0.8, 0, 'warn'], [0.799, 0, 'critical'],
    [1, 85, 'ok'], [1, 85.001, 'warn'], [1, 100, 'warn'], [1, 100.001, 'critical'],
    [0.7, 86, 'critical'],
  ] as const)('classifies pace %s and load %s as %s at the boundaries', (pace, load, expected) => {
    const m = new SimLoadMeter();
    // One constant-ratio sample avoids cumulative floating-point threshold drift.
    m.record(HOLD_SECONDS + 1, pace * (HOLD_SECONDS + 1),
      pace * (HOLD_SECONDS + 1) * 1000 * load / 100, 1, 0, true, 1);
    expect(m.read().severity).toBe(expected);
  });

  it('returns finite neutral defaults for zero denominators and invalid inputs', () => {
    const m = new SimLoadMeter();
    for (const value of [0, NaN, Infinity, -1]) {
      m.reset();
      m.record(value, value, value, value, value, true, value);
      expect(m.read().severity).toBe('neutral');
      for (const v of Object.values(m.read())) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
    }
    m.record(1, 0, 0, 1, 0, true);
    expect(m.read().meanStepMs).toBe(0);
    expect(m.read().severity).toBe('neutral');
  });

  it('keeps a no-step warm-up neutral until there are valid step samples', () => {
    const m = new SimLoadMeter();
    for (let i = 0; i < 60; i++) m.record(STEP, 0, 0, 1, 0, true);
    expect(m.read()).toMatchObject({ active: true, severity: 'neutral', loopPace: 0, meanStepMs: 0 });
  });

  it('records a frame in under 20 microseconds on average (generous overhead bound)', () => {
    const m = new SimLoadMeter(() => 0);
    for (let i = 0; i < 20_000; i++) m.record(STEP, 1, 4, 1, 0, true);
    const start = performance.now();
    for (let i = 0; i < 100_000; i++) m.record(STEP, 1, 4, 1, 0, true);
    expect((performance.now() - start) * 1000 / 100_000).toBeLessThan(20);
  });

  it('resets the whole snapshot when inactive and reuses its identity', () => {
    let now = 0;
    const m = new SimLoadMeter(() => now);
    const snapshot = m.read();
    steady(m, 5, 0.5, 120);
    expect(m.read()).toBe(snapshot);
    m.record(30, 0, 0, 1, 29, false);
    expect(m.read()).toBe(snapshot);
    expect(snapshot).toMatchObject({ active: false, severity: 'neutral', lostSeconds: 0, wallSec: 0, simSec: 0 });
    now = 500;
    m.record(STEP, 1, 4, 1, 0, true);
    expect(snapshot.loopPace).toBeCloseTo(1, 12);
    expect(snapshot.severity).toBe('neutral');
    expect(snapshot.sampleAtMs).toBe(500);
    expect(m.isFresh(1499)).toBe(true);
    expect(m.isFresh(1500)).toBe(false);
    expect(m.isFresh(499)).toBe(false);
    m.reset();
    expect(m.isFresh(500)).toBe(false);
  });
});
