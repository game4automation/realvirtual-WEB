// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { effectiveStepHz, RealtimeStepLadder } from '../src/core/engine/rv-sim-realtime';
import { HOLD_SECONDS, WARMUP_SECONDS, type SimLoadSnapshot } from '../src/core/engine/rv-sim-load-meter';

function harness(modelHz = 60) {
  const ladder = new RealtimeStepLadder(modelHz);
  const sample: SimLoadSnapshot = {
    // plan-2676: loopPace = reached factor, paceRatio = reached / requested (what the ladder judges).
    loopPace: 9, realtimeFactor: 9, speed: 10, paceRatio: 0.9, requestedSec: 10, tickLoadPct: 0, meanStepMs: 0,
    fixedStepMs: 4, wallSec: 1, simSec: 9, lostSeconds: 0,
    severity: 'ok', active: true, sampleAtMs: 0,
  };
  let now = 0;
  const changes: number[] = [];
  function observe(): void { if (ladder.observe(sample, now)) changes.push(ladder.hz); }
  function advance(ms: number, pace = 0.9): void {
    sample.paceRatio = pace;
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      now += 100;
      sample.sampleAtMs = now;
      observe();
    }
  }
  return { ladder, sample, changes, advance, observe, get now() { return now; } };
}

describe('Realtime step ladder', () => {
  it('steps down 250 -> 100 -> 60 only after warmup and sustained low loop pace', () => {
    const h = harness();
    h.observe();
    h.advance((HOLD_SECONDS + WARMUP_SECONDS) * 1000 - 100);
    expect(h.changes).toEqual([]);
    h.advance(100);
    expect(h.changes).toEqual([100]);
    h.advance(4000);
    expect(h.changes).toEqual([100, 60]);
    h.advance(4000);
    expect(h.ladder.floorOverloaded).toBe(true);
    expect(h.changes).toEqual([100, 60, 60]);
    h.advance(10000);
    expect(h.changes).toHaveLength(3);
  });

  it('never steps up on recovery; reset starts a new model or level selection', () => {
    const h = harness();
    h.advance(4000);
    expect(h.ladder.hz).toBe(100);
    h.advance(10000, 1);
    expect(h.ladder.hz).toBe(100);
    h.ladder.reset();
    expect(h.ladder.hz).toBe(250);
  });

  it('breaks the hold on recovery, inactive or stale samples and interruptions', () => {
    const h = harness();
    h.advance(3000);
    h.advance(100, 0.95);
    h.advance(2900);
    expect(h.changes).toEqual([]);
    h.sample.active = false;
    h.observe();
    h.sample.active = true;
    h.advance(3000);
    expect(h.changes).toEqual([]);
    h.ladder.observe(h.sample, h.now + 1000); // stale, even though the last pace was low
    h.advance(3000);
    expect(h.changes).toEqual([]);
    h.ladder.interrupt();
    h.advance(3000);
    expect(h.changes).toEqual([]);
    h.advance(1000);
    expect(h.changes).toEqual([100]);
  });

  it('uses paceRatio (reached / requested, plan-2676 T4) independently of speed, realtimeFactor, severity and CPU load', () => {
    const h = harness();
    h.sample.realtimeFactor = 0.1;
    h.sample.tickLoadPct = 200;
    h.sample.severity = 'critical';
    h.advance(5000, 1);
    expect(h.changes).toEqual([]);
    h.sample.realtimeFactor = 10;
    h.sample.tickLoadPct = 0;
    h.sample.severity = 'ok';
    h.advance(4000, 0.9);
    expect(h.changes).toEqual([100]);
  });

  it.each([
    [60, [250, 100, 60]], [80, [250, 100, 80]], [100, [250, 100, 100]],
    [120, [250, 120, 120]], [250, [250, 250, 250]],
    [500, [500, 500, 500]], [1000, [1000, 1000, 1000]],
  ])('keeps the authored %i Hz floor throughout the ladder', (hz, rates) => {
    expect([0, 1, 2].map(i => effectiveStepHz('Realtime', hz, i))).toEqual(rates);
    expect(effectiveStepHz('High', hz, 0)).toBe(hz);
    expect(effectiveStepHz('Low', hz, 0)).toBe(hz);
    const h = harness(hz);
    h.advance(16000);
    expect(h.ladder.hz).toBe(hz);
    expect(h.ladder.floorOverloaded).toBe(true);
    expect(h.changes.every(rate => rate >= hz)).toBe(true);
  });

  it('ignores repeated reads but keeps sustained low pace across a long telemetry gap', () => {
    const h = harness();
    h.advance(2000);
    for (let i = 0; i < 100; i++) h.observe();
    h.sample.sampleAtMs += 2000;
    h.ladder.observe(h.sample, h.sample.sampleAtMs);
    expect(h.changes).toEqual([]);
    expect(h.ladder.hz).toBe(100);
  });

  it.each(['ticks', 'budget', 'both'])('steps down after 1.5 seconds of %s overload despite measurement gaps', cause => {
    const h = harness();
    h.sample.paceRatio = 1;
    const ratio = cause === 'budget' ? 0 : 0.21;
    const budget = cause !== 'ticks';
    expect(h.ladder.observe(h.sample, 0, ratio, budget)).toBe(false);
    h.sample.sampleAtMs = 1499;
    expect(h.ladder.observe(h.sample, 1499, ratio, budget)).toBe(false);
    h.sample.sampleAtMs = 1500;
    expect(h.ladder.observe(h.sample, 1500, ratio, budget)).toBe(true);
    expect(h.ladder.hz).toBe(100);
    if (ratio > 0) expect(h.ladder.overloadReason).toContain('Ticks discarded');
    if (budget) expect(h.ladder.overloadReason.toLowerCase()).toContain('step budget reached');
    h.sample.sampleAtMs = 3000;
    h.ladder.observe(h.sample, 3000, ratio, budget);
    h.sample.sampleAtMs = 4500;
    expect(h.ladder.observe(h.sample, 4500, ratio, budget)).toBe(true);
    expect(h.ladder.hz).toBe(60);
  });

  it('requires more than 20 percent discarded ticks and keeps explicit overload through stale load telemetry', () => {
    const h = harness();
    h.sample.paceRatio = 1;
    for (let at = 0; at <= 5000; at += 250) {
      h.sample.sampleAtMs = at;
      h.ladder.observe(h.sample, at, 0.2);
    }
    expect(h.ladder.hz).toBe(250);
    h.sample.active = false;
    h.ladder.observe(h.sample, 6000, 0.3);
    expect(h.ladder.observe(h.sample, 7600, 0.3)).toBe(true);
    expect(h.ladder.hz).toBe(100);
  });

  it.each([30, 60, 500, 1000])('falls back only after five critical seconds at the last rung, keeping the %i Hz model floor', modelHz => {
    const h = harness(modelHz);
    h.ladder.index = 2;
    h.sample.paceRatio = 0.7;
    h.observe();
    h.advance(4900, 0.7);
    expect(h.ladder.fallback).toBe(false);
    h.advance(100, 0.7);
    expect(h.ladder.fallback).toBe(true);
    expect(h.ladder.hz).toBe(Math.max(60, modelHz));
    h.advance(10_000, 1);
    expect(h.ladder.fallback).toBe(true);
    h.ladder.reset();
    expect(h.ladder.fallback).toBe(false);
  });

  it('restarts the critical hold on recovery or an intentional interruption', () => {
    const h = harness(500);
    h.advance(4000, 0.7);
    h.advance(100, 0.8);
    h.advance(4900, 0.7);
    expect(h.ladder.fallback).toBe(false);
    h.ladder.interrupt();
    h.advance(5000, 0.7);
    expect(h.ladder.fallback).toBe(false);
    h.advance(100, 0.7);
    expect(h.ladder.fallback).toBe(true);
  });
});
