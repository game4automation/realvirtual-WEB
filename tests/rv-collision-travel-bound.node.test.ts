// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Matrix4, Vector3 } from 'three';
import { travelBoundMm } from '../src/core/engine/rv-collision-path-sampling';

describe('travelBoundMm', () => {
  it('bounds two rotary axes using the larger endpoint radius', () => {
    // d=[pi/2,pi], R=[2,0.5]: 1000*((pi/2)*(2+pi*0.5)+pi*0.5).
    expect(travelBoundMm([0, 0], [90, 180], [1, 0.5], [2, 0.25], [true, true]))
      .toBeCloseTo(1000 * ((Math.PI / 2) * (2 + Math.PI * 0.5) + Math.PI * 0.5), 9);
  });

  it('includes the products of three or more deltas for three rotary axes', () => {
    // Recurrence tip first: D3=0; d=[pi,pi/2,pi/6], R=[3,2,1].
    // D2 = (pi/6)*(1+0) = pi/6
    // D1 = D2 + (pi/2)*(2+D2) = pi/6 + pi + pi^2/12
    // D0 = D1 + pi*(3+D1): this contains the triple product pi*(pi/2)*(pi/6)*1 that a pairwise sum drops.
    const p = Math.PI, d2 = p / 6, d1 = d2 + (p / 2) * (2 + d2), d0 = d1 + p * (3 + d1);
    expect(travelBoundMm([0, 0, 0], [180, 90, 30], [3, 2, 1], [3, 2, 1], [true, true, true]))
      .toBeCloseTo(1000 * d0, 9);
    // Same value expanded by hand: D0 = D1*(1+pi) + 3*pi.
    expect(d0).toBeCloseTo((p / 6 + p + p * p / 12) * (1 + p) + 3 * p, 12);
  });

  it('converts linear millimetres to metres and back', () => {
    // |-125-125|/1000 = 0.25 m; 0.25*1000 = 250 mm, radius has no effect.
    expect(travelBoundMm([125], [-125], [0], [0], [false])).toBe(250);
  });

  it('includes downstream linear travel inside a rotary bound', () => {
    // d=[0.1 m,pi/2 rad,0.2 m], R=[0,2,0]: 1000*(0.1+(pi/2)*(2+0.2)+0.2).
    expect(travelBoundMm([0, 0, 0], [100, 90, 200], [0, 2, 0], [0, 1, 0], [false, true, false]))
      .toBeCloseTo(1000 * (0.1 + (Math.PI / 2) * 2.2 + 0.2), 9);
  });

  it('returns zero for zero motion, including an empty chain', () => {
    expect(travelBoundMm([12, 345], [12, 345], [2, 0], [3, 0], [true, false])).toBe(0);
    expect(travelBoundMm([], [], [], [], [])).toBe(0);
  });

  it('returns Infinity for each mismatched length and non-finite input', () => {
    expect(travelBoundMm([0], [], [1], [1], [true])).toBe(Infinity);
    expect(travelBoundMm([0], [1], [], [1], [true])).toBe(Infinity);
    expect(travelBoundMm([0], [1], [1], [], [true])).toBe(Infinity);
    expect(travelBoundMm([0], [1], [1], [1], [])).toBe(Infinity);
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(travelBoundMm([value], [1], [1], [1], [true])).toBe(Infinity);
      expect(travelBoundMm([0], [value], [1], [1], [true])).toBe(Infinity);
      expect(travelBoundMm([0], [1], [value], [1], [true])).toBe(Infinity);
      expect(travelBoundMm([0], [1], [1], [value], [true])).toBe(Infinity);
    }
  });

  it('never turns overflow or invalid radii into a small bound', () => {
    expect(travelBoundMm([-Number.MAX_VALUE], [Number.MAX_VALUE], [1], [1], [true])).toBe(Infinity);
    expect(travelBoundMm([0], [Number.MAX_VALUE], [Number.MAX_VALUE], [1], [true])).toBe(Infinity);
    expect(travelBoundMm([0], [1], [-1], [1], [true])).toBe(Infinity);
  });
});

// Property test: random serial chains, points rigidly attached below each axis (PTP = joint interpolation).
function rng(seed: number) {
  return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
interface Chain { rotary: boolean[]; dir: Vector3[]; offset: Vector3[]; points: Vector3[][] }
function randomChain(r: () => number, linearAt: number): Chain {
  const unit = () => new Vector3(r() - 0.5, r() - 0.5, r() - 0.5).normalize();
  const rotary = Array.from({ length: 6 }, (_, j) => j !== linearAt);
  return { rotary, dir: rotary.map(unit),
    offset: rotary.map(() => new Vector3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(0.8)),
    points: rotary.map(() => Array.from({ length: 3 }, () => new Vector3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(0.8))) };
}
/** World points (per frame) and per-axis radii in metres at joint values q (degrees / mm). */
function pose(c: Chain, q: readonly number[]) {
  const frame = new Matrix4(), points: Vector3[] = [], frameOf: number[] = [];
  const lines: { origin: Vector3; dir: Vector3 }[] = [];
  for (let j = 0; j < 6; j++) {
    frame.multiply(new Matrix4().makeTranslation(c.offset[j]));
    lines.push({ origin: new Vector3().setFromMatrixPosition(frame), dir: c.dir[j].clone().transformDirection(frame) });
    frame.multiply(c.rotary[j] ? new Matrix4().makeRotationAxis(c.dir[j], q[j] * Math.PI / 180)
      : new Matrix4().makeTranslation(c.dir[j].clone().multiplyScalar(q[j] / 1000)));
    for (const p of c.points[j]) { points.push(p.clone().applyMatrix4(frame)); frameOf.push(j); }
  }
  const radii = lines.map((line, j) => {
    if (!c.rotary[j]) return 0;
    let R = 0;
    points.forEach((pt, i) => { if (frameOf[i] >= j) R = Math.max(R, pt.clone().sub(line.origin).cross(line.dir).length()); });
    return R;
  });
  return { points, radii };
}

describe('travelBoundMm property: joint-space interpolation with endpoint radii', () => {
  it('bounds displacement and the two-sided sum (A->C, B->C) by travel(A,B), 300 seeded chains', () => {
    const r = rng(2514), TOL = 1e-9;
    let interiorExceeds = 0, interiorMaxRatio = 1;
    for (let n = 0; n < 300; n++) {
      const c = randomChain(r, n % 3 === 0 ? 2 : -1); // every third chain has a linear axis (axis 2)
      const qA = c.rotary.map(() => (r() - 0.5) * 360);
      const qB = qA.map((v, j) => v + (r() - 0.5) * 2 * (c.rotary[j] ? 10 : 50)); // up to 10 deg / 50 mm
      const t = 0.05 + 0.9 * r();
      const qC = qA.map((v, j) => v + (qB[j] - v) * t);
      const A = pose(c, qA), B = pose(c, qB), C = pose(c, qC);
      const travel = travelBoundMm(qA, qB, A.radii, B.radii, c.rotary);
      // (a) bound(A->C) with the radii of A, and bound(B->C) with the radii of B.
      const fromA = travelBoundMm(qA, qC, A.radii, A.radii, c.rotary);
      const fromB = travelBoundMm(qB, qC, B.radii, B.radii, c.rotary);
      // (b) convexity: the two partial bounds never exceed the full one (float tolerance 1e-9 relative + 1e-9 mm).
      expect(fromA + fromB).toBeLessThanOrEqual(travel * (1 + TOL) + TOL);
      for (let i = 0; i < C.points.length; i++) {
        const dA = C.points[i].distanceTo(A.points[i]) * 1000, dB = C.points[i].distanceTo(B.points[i]) * 1000;
        expect(dA).toBeLessThanOrEqual(fromA * (1 + TOL) + TOL);
        expect(dB).toBeLessThanOrEqual(fromB * (1 + TOL) + TOL);
        // (c) therefore a touch needs gapA + gapB <= |PC-PA| + |PC-PB| <= travel(A,B).
        expect(dA + dB).toBeLessThanOrEqual(travel * (1 + TOL) + TOL);
      }
      // Diagnostic only (no assertion): interior radii above the endpoint maximum.
      for (let s = 1; s < 200; s++) {
        const R = pose(c, qA.map((v, j) => v + (qB[j] - v) * s / 200)).radii;
        R.forEach((v, j) => { const e = Math.max(A.radii[j], B.radii[j]); if (v > e + 1e-12) { interiorExceeds++; interiorMaxRatio = Math.max(interiorMaxRatio, v / e); } });
      }
    }
    console.info(`travelBoundMm property: interior radius above max(R(A),R(B)) in ${interiorExceeds} (pose, axis) cases, worst ratio ${interiorMaxRatio.toFixed(4)}; not a bound violation (outer-axis drift is inside the recurrence)`);
    // No LIN assertion: between two coarse LIN poses the joint path is not linear (documented approximation).
  });
});
