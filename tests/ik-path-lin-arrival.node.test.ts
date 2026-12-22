// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { linProfileStep, type LinProfileState } from '../src/core/engine/rv-ik-path';

// LOP #522: a LIN segment must arrive within the acceleration limit - no residual speed into the target and no
// one-step snap of a remainder. Per-step TCP speed is derived from the profile positions.
const SPEED_MM = 300;
const ACCEL_MM = 1000;
const ACCEL = ACCEL_MM / 1000; // m/s^2

function run(distanceM: number, dt: number): { speeds: number[]; frac: number[]; endPosition: number; endSpeed: number } {
  const s: LinProfileState = { distance: distanceM, position: 0, speed: 0, decel: false };
  const speeds: number[] = [];
  const frac: number[] = [];
  let prev = 0;
  for (let i = 0; i < 200000; i++) {
    const f = linProfileStep(s, SPEED_MM, ACCEL_MM, dt, 1, 1, s);
    speeds.push((f * distanceM - prev) / dt);
    frac.push(f);
    prev = f * distanceM;
    if (f >= 1) break;
  }
  return { speeds, frac, endPosition: s.position, endSpeed: s.speed };
}

describe('LOP #522 LIN arrival within the acceleration limit', () => {
  for (const dt of [1 / 60, 0.004]) {
    for (let k = 0; k < 20; k++) {
      const lengthMm = 50 + (k * 100) / 19;
      const distance = lengthMm / 1000;
      const label = `length ${lengthMm.toFixed(2)} mm, dt ${dt.toFixed(4)}`;
      // (iii) the profile ends exactly on the distance, at rest
      it(`${label}: ends on the distance at rest`, () => {
        const r = run(distance, dt);
        expect(r.frac[r.frac.length - 1]).toBe(1);
        expect(r.endPosition).toBeCloseTo(distance, 12);
        expect(r.endSpeed).toBeLessThanOrEqual(1e-12);
      });
      // (i) the final step carries no more than one acceleration quantum
      it(`${label}: final step within a*dt`, () => {
        const r = run(distance, dt);
        expect(r.speeds[r.speeds.length - 1]).toBeLessThanOrEqual(ACCEL * dt + 1e-9);
      });
      // (ii) acceleration over the whole segment, including start and stop
      it(`${label}: max |dv/dt| within 1.05 a`, () => {
        const r = run(distance, dt);
        let maxAcc = 0;
        let prev = 0;
        for (const v of [...r.speeds, 0]) { maxAcc = Math.max(maxAcc, Math.abs(v - prev) / dt); prev = v; }
        expect(maxAcc).toBeLessThanOrEqual(1.05 * ACCEL);
      });
    }
  }
});
