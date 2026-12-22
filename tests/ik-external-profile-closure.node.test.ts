// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2397 Phase 2, second rework (point 5): the trapezoid of the external-axis profile keeps its limits in
// EVERY step, handles acceleration + cruise + braking inside one step and always terminates.
import { describe, it, expect } from 'vitest';
import { ExternalProfile } from '../src/core/engine/rv-ik-external-profile';

interface Trace { steps: number; u: number[]; v: number[] }

function run(dist: number, vmaxMm: number, amaxMm: number, dts: number[], maxSteps = 20000): Trace {
  const p = new ExternalProfile();
  p.start({ vmax: vmaxMm / dist, amax: amaxMm / dist, jerk: Infinity });
  const u: number[] = [0], v: number[] = [0];
  let i = 0;
  while (u[u.length - 1] < 1 && i < maxSteps) {
    const dt = dts[i % dts.length];
    u.push(p.step(dt, 1));
    v.push((p as unknown as { speed: number }).speed);
    i++;
  }
  return { steps: i, u, v };
}

function checkLimits(tr: Trace, dist: number, vmaxMm: number, amaxMm: number, dts: number[]): void {
  const vmax = vmaxMm / dist, amax = amaxMm / dist;
  let bad = '';
  for (let i = 1; i < tr.u.length && !bad; i++) {
    const dt = dts[(i - 1) % dts.length];
    if (tr.u[i] < tr.u[i - 1]) bad = 'u went back at step ' + i;
    else if (tr.u[i] - tr.u[i - 1] > vmax * dt * (1 + 1e-9) + 1e-12) bad = 'velocity limit exceeded at step ' + i;
    else if (tr.v[i] > vmax * (1 + 1e-9)) bad = 'speed above vmax at step ' + i;
    else if (Math.abs(tr.v[i] - tr.v[i - 1]) > amax * dt * (1 + 1e-6) + 1e-12) bad = 'acceleration limit exceeded at step ' + i;
  }
  expect(bad).toBe('');
}

describe('external profile closure (trapezoid)', () => {
  it('counterexample 1: vmax=10, amax=10000, dt=0.011 does not jump to the end in the first step', () => {
    const tr = run(1, 10, 10000, [0.011]);
    expect(tr.u[1]).toBeLessThanOrEqual(10 * 0.011 + 1e-12);
    expect(tr.u[1]).toBeLessThan(1);
    checkLimits(tr, 1, 10, 10000, [0.011]);
    expect(tr.u[tr.u.length - 1]).toBe(1);
  });

  it('counterexample 2: 10 mm, 256 mm/s, 409.6 mm/s^2, dt=1/64 terminates (no creeping at 0.9999999999999999)', () => {
    const tr = run(10, 256, 409.6, [1 / 64], 100_000);
    expect(tr.u[tr.u.length - 1]).toBe(1);
    expect(tr.steps).toBeLessThan(2000);
    checkLimits(tr, 10, 256, 409.6, [1 / 64]);
  });

  it('grid over distance / vmax / amax / dt: limits hold in every step and the segment terminates in a bounded number of steps', () => {
    for (const dist of [0.001, 0.05, 1, 10, 333.3, 5000])
      for (const vmax of [1, 10, 256, 5000])
        for (const amax of [1, 409.6, 10000, 1e6])
          for (const dt of [1e-4, 1 / 64, 0.011, 0.1, 1, 50]) {
            const tExact = dist / vmax + vmax / amax;
            if (tExact / dt > 20_000) continue; // too many steps for a unit test; covered by the closed-form case
            const tr = run(dist, vmax, amax, [dt], 30_000);
            expect(tr.u[tr.u.length - 1], `d=${dist} v=${vmax} a=${amax} dt=${dt}`).toBe(1);
            checkLimits(tr, dist, vmax, amax, [dt]);
            // bounded: the exact time is at most t_acc + t_cruise + t_dec (+ one step of closure)
            expect(tr.steps * dt).toBeLessThanOrEqual(tExact + 2 * dt + 1e-9);
          }
  });

  it('a real change of dt during the travel keeps the limits and terminates', () => {
    const dts = [1 / 64, 1 / 64, 0.2, 1 / 128, 0.011, 0.5, 1 / 60];
    const tr = run(200, 100, 300, dts);
    expect(tr.u[tr.u.length - 1]).toBe(1);
    checkLimits(tr, 200, 100, 300, dts);
  });

  it('a step larger than the whole travel time completes with speed 0', () => {
    const tr = run(5, 100, 1000, [30]);
    expect(tr.steps).toBe(1);
    expect(tr.u[1]).toBe(1);
  });

  it('matches the closed-form trapezoid when dt is small', () => {
    const d = 1000, vm = 100, am = 50, dt = 1e-3;
    const p = new ExternalProfile();
    p.start({ vmax: vm / d, amax: am / d, jerk: Infinity });
    let t = 0, u = 0;
    while (u < 1) { u = p.step(dt, 1); t += dt; }
    const exact = d / vm + vm / am;
    expect(Math.abs(t - exact)).toBeLessThan(0.01);
  });
});

it('a tiny remaining distance cannot bypass the remaining braking time', () => {
  const p = new ExternalProfile();
  p.start({ vmax: 1, amax: 1, jerk: Infinity });
  const state = p as unknown as { u: number; speed: number; decel: boolean };
  state.u = 0.9999999999995; state.speed = 1e-6; state.decel = true;
  const before = state.speed;
  expect(p.step(1e-8, 1)).toBeLessThan(1);
  expect(Math.abs(state.speed - before)).toBeLessThanOrEqual(1e-8 * (1 + 1e-9));
  for (let i = 0; i < 200 && state.u < 1; i++) p.step(1e-8, 1);
  expect(state.u).toBe(1);
  expect(state.speed).toBe(0);
});
