// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2436 SPIKE Phase 0 (S1): cycle-time model of the stacker crane.

import { describe, expect, it } from 'vitest';
import {
  axisProfile,
  doubleCycle,
  meanCycleTimes,
  moveSection,
  singleCycleRetrieve,
  singleCycleStore,
  type StackerCraneGeometry,
} from '@rv/core/storage-locations/stacker-crane-time';

// Reference grid of the spike brief: 10 columns x 6 levels, pitch 1900 / 1600 mm,
// travel 3000 mm/s, lift 1000 mm/s, 500 mm/s² on both axes, fork 8 s.
// Assumption: the handover point is at (0,0); column 0 sits one column pitch away from it
// (x = 1900 mm), level 0 is at handover height (z = 0).
const GEO: StackerCraneGeometry = {
  columns: 10,
  levels: 6,
  columnPitch: 1900,
  levelPitch: 1600,
  firstColumnOffset: 1900,
  firstLevelOffset: 0,
  handover: { x: 0, z: 0 },
  travel: { speed: 3000, acceleration: 500 },
  lift: { speed: 1000, acceleration: 500 },
  forkTime: 8,
};

function within1pct(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(Math.abs(expected) * 0.01);
}

describe('stacker-crane-time (plan-2436 S1)', () => {
  // ---------------------------------------------------------------------------
  // (a) Hand calculation, derived here independently of the implementation.
  //
  // Travel axis: reaching 3000 mm/s at 500 mm/s² takes 6 s and 0.5*500*36 = 9000 mm;
  // accelerate + brake therefore need 18000 mm. Below 18000 mm the move is a
  // triangle: half the distance is accelerated, s/2 = 0.5*a*t² -> t_half = sqrt(s/a).
  // Lift axis: reaching 1000 mm/s takes 2 s and 1000 mm; ramp distance 2000 mm.
  //
  // Near bin (col 0, lev 0): x = 1900, z = 0.
  //   travel: triangle, t_half = sqrt(1900/500) = sqrt(3.8) = 1.94936 s -> 3.89872 s
  //   lift:   0 s
  //   section = 3.89872 s; single cycle = pick 8 + 3.89872 + put 8 + 3.89872 = 23.7974 s
  // Mid bin (col 4, lev 3): x = 1900 + 4*1900 = 9500, z = 3*1600 = 4800.
  //   travel: triangle, t_half = sqrt(9500/500) = sqrt(19) = 4.35890 s -> 8.71780 s
  //   lift:   trapezoid: 2 s up + 2 s down cover 2000 mm, 2800 mm at 1000 mm/s = 2.8 s -> 6.8 s
  //   section = max = 8.71780 s; single cycle = 16 + 2*8.71780 = 33.4356 s
  // Far bin (col 9, lev 5): x = 1900 + 9*1900 = 19000, z = 5*1600 = 8000.
  //   travel: trapezoid: 12 s ramps cover 18000 mm, 1000 mm at 3000 mm/s = 0.33333 s -> 12.33333 s
  //   lift:   trapezoid: 4 s ramps cover 2000 mm, 6000 mm at 1000 mm/s = 6 s -> 10 s
  //   section = 12.33333 s; single cycle = 16 + 2*12.33333 = 40.6667 s
  // ---------------------------------------------------------------------------
  it('(a) near / mid / far bin match the hand calculation within 1 %', () => {
    within1pct(singleCycleStore({ column: 0, level: 0 }, GEO).duration, 23.7974);
    within1pct(singleCycleStore({ column: 4, level: 3 }, GEO).duration, 33.4356);
    within1pct(singleCycleStore({ column: 9, level: 5 }, GEO).duration, 40.6667);
    // Retrieval has the same steps in another order.
    within1pct(singleCycleRetrieve({ column: 9, level: 5 }, GEO).duration, 40.6667);
    // Per-axis profile of the far section, as S3 will need it.
    const far = moveSection(GEO.handover, { x: 19000, z: 8000 }, GEO);
    within1pct(far.travel.tAccel, 6);
    within1pct(far.travel.tConst, 0.33333);
    within1pct(far.lift.tConst, 6);
    within1pct(far.lift.duration, 10);
    expect(far.travel.triangular).toBe(false);
  });

  it('(b) triangle and trapezoid agree at the boundary', () => {
    const limits = GEO.travel;
    const boundary = (limits.speed * limits.speed) / limits.acceleration; // 18000 mm
    const at = axisProfile(boundary, limits);
    const below = axisProfile(boundary - 1e-6, limits);
    const above = axisProfile(boundary + 1e-6, limits);
    expect(at.duration).toBeCloseTo(12, 9);
    expect(below.triangular).toBe(true);
    expect(above.triangular).toBe(false);
    expect(Math.abs(below.duration - above.duration)).toBeLessThan(1e-6);
    expect(below.peakSpeed).toBeCloseTo(3000, 3);
    // Short move: peak speed stays under the limit.
    const short = axisProfile(1600, GEO.lift);
    expect(short.triangular).toBe(true);
    expect(short.peakSpeed).toBeLessThan(GEO.lift.speed);
    expect(short.tConst).toBe(0);
    // Distance covered equals the area under the profile.
    for (const p of [short, above, axisProfile(5000, GEO.travel)]) {
      const area = p.peakSpeed * (p.tAccel / 2 + p.tConst + p.tBrake / 2);
      expect(area).toBeCloseTo(p.distance, 6);
    }
  });

  it('(c) sections are symmetric and monotonic in distance', () => {
    const a = { x: 3800, z: 1600 };
    const b = { x: 15200, z: 6400 };
    expect(moveSection(a, b, GEO).duration).toBeCloseTo(moveSection(b, a, GEO).duration, 12);
    expect(moveSection(a, b, GEO).travel.direction).toBe(1);
    expect(moveSection(b, a, GEO).travel.direction).toBe(-1);
    let prev = -1;
    for (let c = 0; c < GEO.columns; c++) {
      const t = singleCycleStore({ column: c, level: 2 }, GEO).duration;
      expect(t).toBeGreaterThanOrEqual(prev);
      prev = t;
    }
    prev = -1;
    for (let l = 0; l < GEO.levels; l++) {
      const t = singleCycleStore({ column: 0, level: l }, GEO).duration;
      expect(t).toBeGreaterThanOrEqual(prev);
      prev = t;
    }
  });

  it('(d) a double cycle is the sum of its sections and fork actions', () => {
    const plan = doubleCycle({ column: 0, level: 0 }, { column: 9, level: 5 }, GEO);
    expect(plan.steps.map(s => s.kind)).toEqual(['pick', 'move', 'put', 'move', 'pick', 'move', 'put']);
    const sum = plan.steps.reduce((acc, s) => acc + s.duration, 0);
    expect(plan.duration).toBeCloseTo(sum, 12);
    // Hand: 3.89872 (H->A) + A->B: dx 17100 triangle 2*sqrt(34.2) = 11.69615, dz 8000 -> 10
    //       -> 11.69615 + B->H 12.33333 + 4 forks * 8 = 59.9282 s
    within1pct(plan.duration, 59.9282);
    // Double cycle saves one return trip versus two single cycles.
    const two = singleCycleStore({ column: 0, level: 0 }, GEO).duration + singleCycleRetrieve({ column: 9, level: 5 }, GEO).duration;
    expect(plan.duration).toBeLessThan(two);
  });

  it('reports the mean cycle times of the reference grid', () => {
    const m = meanCycleTimes(GEO);
    // eslint-disable-next-line no-console
    console.log(`[plan-2436 S1] mean single ${m.single.toFixed(3)} s, mean double ${m.double.toFixed(3)} s, mean double (A != B) ${m.doubleDistinct.toFixed(3)} s`);
    expect(m.single).toBeGreaterThan(23.79);
    expect(m.single).toBeLessThan(40.67);
    expect(m.double).toBeGreaterThan(m.single);
  });
});
