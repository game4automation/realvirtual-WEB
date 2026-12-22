// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 (2.7a B-E, H; tests 9.6a IKPath part, 9.9): an IKPath on a robot with an external axis
 * replays AxisPos + ExternalAxisPos WITHOUT any solver: ONE profile over all seven channels, every channel
 * arrives in the same step, every channel respects its own drive limits (measured), the path owns the rail
 * drive, the override acts per step, and a drive loop around it changes nothing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { claimAxes, releaseAllAxes, releaseAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { externalProfileLimits, externalProfileRefusal, ExternalProfile } from '../src/core/engine/rv-ik-external-profile';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { IK_PATH_EXTERNAL_HINT_CODE } from '../src/core/hmi/external-axis-problems';
import { setDriveSpeedOverride, getDriveSpeedOverride } from '../src/core/engine/rv-speed-override';

import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); setDriveSpeedOverride(1); });

describe('IKPath PTP on a robot with an external axis (2.7a B/C)', () => {
  it('replays AxisPos + ExternalAxisPos and all seven drives arrive in the same step', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [40, -20, 10, 0, 30, -60], railMm: 1500 }]);
    rig.path.startPath();
    let step = 0;
    const all = [...rig.joints, rig.rail];
    const start = all.map(d => d.currentPosition);
    const dest = [40, -20, 10, 0, 30, -60, 1500];
    let worstSpread = 0;
    while (!rig.path.PathIsFinished && step < 5000) {
      rig.tick(0.01); step++;
      // the fraction of its own travel every moving channel has covered: one u, so all equal at every step
      const fractions = all.map((d, i) => dest[i] === start[i] ? NaN : (d.currentPosition - start[i]) / (dest[i] - start[i])).filter(Number.isFinite);
      worstSpread = Math.max(worstSpread, Math.max(...fractions) - Math.min(...fractions));
    }
    expect(rig.path.PathIsFinished).toBe(true);
    all.forEach((d, i) => expect(d.currentPosition).toBeCloseTo(dest[i], 9));
    expect(worstSpread).toBeLessThan(1e-9);
    expect(rig.events.map(e => e.type)).toEqual(['started', 'target-reached', 'finished']);
    expect(rig.rail.positionOverwrite).toBe(false);
  });

  it('keeps every channel inside its own speed limit (measured), the slowest channel sets the pace', () => {
    // joint 0 moves 90 deg at 30 deg/s (3 s), the rail 1000 mm at 500 mm/s (2 s): joint 0 paces the move
    const joints = SIX(); joints[0] = { speed: 30, accel: 100, useAccel: false };
    const rig = buildRig(joints, RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1000 }]);
    rig.path.startPath();
    const dt = 0.01;
    let prev = [0, 0]; let maxV = [0, 0]; let ticks = 0;
    while (!rig.path.PathIsFinished && ticks < 2000) {
      rig.tick(dt); ticks++;
      const cur = [rig.joints[0].currentPosition, rig.rail.currentPosition];
      maxV = [Math.max(maxV[0], Math.abs(cur[0] - prev[0]) / dt), Math.max(maxV[1], Math.abs(cur[1] - prev[1]) / dt)];
      prev = cur;
    }
    expect(maxV[0]).toBeLessThanOrEqual(30 + 1e-6);
    expect(maxV[1]).toBeLessThanOrEqual(500 + 1e-6);
    expect(ticks * dt).toBeGreaterThanOrEqual(3 - 0.05);
    expect(ticks * dt).toBeLessThan(3.2);
  });

  it('a rail with a much smaller acceleration paces all channels; no channel exceeds its acceleration (measured)', () => {
    const joints = SIX({ speed: 90, accel: 400, useAccel: true });
    const rail = { ...RAIL, accel: 50, useAccel: true, speed: 400 };
    const rig = buildRig(joints, rail, [{ axisPos: [60, 30, -45, 20, 10, 5], railMm: 800 }]);
    rig.path.startPath();
    const dt = 0.005;
    const all = [...rig.joints, rig.rail];
    const lim = [...joints.map(j => j.accel), rail.accel];
    let prevPos = all.map(d => d.currentPosition); let prevVel = all.map(() => 0); let ticks = 0;
    const maxA = all.map(() => 0);
    while (!rig.path.PathIsFinished && ticks < 20000) {
      rig.tick(dt); ticks++;
      const pos = all.map(d => d.currentPosition);
      const vel = pos.map((p, i) => (p - prevPos[i]) / dt);
      if (ticks > 2) vel.forEach((v, i) => { maxA[i] = Math.max(maxA[i], Math.abs(v - prevVel[i]) / dt); });
      prevPos = pos; prevVel = vel;
    }
    expect(rig.path.PathIsFinished).toBe(true);
    // the discrete trapezoid has the step input of its own corners (one dt of rounding)
    maxA.forEach((a, i) => expect(a, `channel ${i}`).toBeLessThanOrEqual(lim[i] * 1.06 + 1e-6));
  });

  it('SmoothAcceleration without a smooth-motion provider runs the trapezoid and reports ONE hint per path', () => {
    const joints = SIX({ speed: 90, accel: 300, useAccel: true, smooth: true, jerk: 1000 });
    const rig = buildRig(joints, { ...RAIL, accel: 200, useAccel: true, smooth: true, jerk: 4000 },
      [{ axisPos: [30, 0, 0, 0, 0, 0], railMm: 500 }, { axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }]);
    rig.path.startPath();
    expect(rig.run()).toBeGreaterThan(0);
    expect(rig.path.PathIsFinished).toBe(true);
    const hints = getProblems().filter(p => p.code === IK_PATH_EXTERNAL_HINT_CODE);
    expect(hints).toHaveLength(1);
    expect(hints[0].severity).toBe('info');
  });

  it('the override acts on the next step: halving it doubles the remaining time', () => {
    const run = (switchAt: number | null): number => {
      const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 0 }]);
      rig.path.startPath();
      let t = 0; let n = 0;
      while (!rig.path.PathIsFinished && n < 5000) {
        if (switchAt !== null && n === switchAt) rig.path.SpeedOverride = 0.5;
        rig.tick(0.01); n++; t += 0.01;
      }
      return t;
    };
    const full = run(null);
    expect(full).toBeCloseTo(1, 1);
    const half = run(50); // 0.5 s at full speed, the remaining 0.5 s at half speed -> 1.5 s
    expect(half).toBeCloseTo(1.5, 1);
    expect(getDriveSpeedOverride()).toBe(1);
  });

  // plan-2676 D5: the global speed factor is more fixed steps per frame (loop time scale), so
  // the path takes the same number of nominal steps at factor 2 as at factor 1.
  it('the global speed factor leaves the per-step motion nominal, like the LIN branch', () => {
    setDriveSpeedOverride(2);
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 0 }]);
    rig.path.startPath();
    const ticks = rig.run();
    expect(ticks * 0.01).toBeCloseTo(1, 1);
  });

  it('a target outside the rail limits is skipped by name and the path continues', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [10, 0, 0, 0, 0, 0], railMm: 5000 }, { axisPos: [20, 0, 0, 0, 0, 0], railMm: 100 }]);
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'target-skipped' && e.reason === 'external-axis-limits')).toBe(true);
    expect(rig.rail.currentPosition).toBeCloseTo(100, 9);
  });

  it('a LIN target without a solver falls back to the PTP rail move (replay, community)', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [10, 0, 0, 0, 0, 0], railMm: 0 }, { axisPos: [40, 0, 0, 0, 0, 0], railMm: 900 }]);
    (rig.path.targets[1] as RVIKTarget).InterpolationToTarget = 'Linear';
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'lin-fallback' && e.reason === 'unavailable')).toBe(true);
    expect(rig.rail.currentPosition).toBeCloseTo(900, 9);
    expect(rig.joints[0].currentPosition).toBeCloseTo(40, 9);
  });
});

describe('ownership and lifecycle (2.7a B)', () => {
  it('owns the rail drive: a claim on the rail pauses the path, release resumes it', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1000 }]);
    rig.path.startPath();
    rig.tick(0.01);
    const owner = {};
    claimAxes([rig.rail], owner);
    const before = rig.rail.currentPosition;
    for (let i = 0; i < 20; i++) rig.tick(0.01);
    expect(rig.rail.currentPosition).toBe(before);
    expect(rig.path.PathIsFinished).toBe(false);
  });

  it('cancel stops all seven drives and leaves the configuration fields untouched', () => {
    const joints = SIX({ speed: 90, accel: 100, useAccel: true });
    const rig = buildRig(joints, { ...RAIL, accel: 80, useAccel: true }, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 2000 }]);
    const before = [...rig.joints, rig.rail].map(d => [d.TargetSpeed, d.Acceleration, d.UseAcceleration, d.SmoothAcceleration, d.UseLimits]);
    rig.path.startPath();
    for (let i = 0; i < 30; i++) rig.tick(0.01);
    rig.path.cancel();
    const pos = [...rig.joints, rig.rail].map(d => d.currentPosition);
    for (let i = 0; i < 30; i++) rig.tick(0.01);
    expect([...rig.joints, rig.rail].map(d => d.currentPosition)).toEqual(pos);
    expect([...rig.joints, rig.rail].map(d => [d.TargetSpeed, d.Acceleration, d.UseAcceleration, d.SmoothAcceleration, d.UseLimits])).toEqual(before);
    expect(rig.rail.positionOverwrite).toBe(false);
    expect(rig.events.at(-1)?.type).toBe('cancelled');
  });

  it('the real drive loop around the path does not disturb the profile (positionOverwrite holds the sample)', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1000 }]);
    rig.path.startPath();
    const trace: number[] = [];
    while (!rig.path.PathIsFinished && trace.length < 5000) { rig.tick(0.01); trace.push(rig.rail.currentPosition); }
    expect(trace.at(-1)).toBeCloseTo(1000, 9);
    // linear in time (rectangular profile): equal steps
    const steps = trace.slice(1, -2).map((v, i) => v - trace[i]);
    expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(1e-6);
  });
});

describe('profile limits (2.7a C)', () => {
  it('converts every limit into u one channel at a time and takes the minima; channels without travel do not limit', () => {
    const l = externalProfileLimits([
      { delta: 100, speed: 50, acceleration: 200, jerk: 0 },        // 0.5 /s, 2 /s^2
      { delta: 1000, speed: 300, acceleration: 100, jerk: 5000 },   // 0.3 /s, 0.1 /s^2, 5 /s^3
      { delta: 0, speed: 1, acceleration: 1, jerk: 1 },
      { delta: 10, speed: 400, acceleration: 0, jerk: 0 },          // does not accelerate: only speed 40 /s
    ]);
    expect(l.vmax).toBeCloseTo(0.3, 12);
    expect(l.amax).toBeCloseTo(0.1, 12);
    expect(l.jerk).toBeCloseTo(5, 12);
  });

  it('no accelerating channel: rectangular; one accelerating channel: trapezoid that still ends at u = 1', () => {
    const rect = new ExternalProfile();
    rect.start(externalProfileLimits([{ delta: 100, speed: 100, acceleration: 0, jerk: 0 }]));
    expect(rect.step(0.1, 1)).toBeCloseTo(0.1, 12);
    expect(rect.step(0.1, 1)).toBeCloseTo(0.2, 12);
    const trap = new ExternalProfile();
    trap.start(externalProfileLimits([{ delta: 100, speed: 100, acceleration: 100, jerk: 0 }]));
    let u = 0; let n = 0;
    while (u < 1 && n < 10000) { u = trap.step(0.001, 1); n++; }
    expect(u).toBe(1);
    expect(n * 0.001).toBeCloseTo(2, 1);   // a triangle: 1 s up, 1 s down
  });
});

describe('the end step and the standstill respect the limits (2.7a C, review 2397 #5)', () => {
  /** Positions of a profile in its own unit after every step INCLUDING the last, then `rest` steps of standstill. */
  function trace(delta: number, speed: number, acceleration: number, jerk: number, dt: number, rest = 3): number[] {
    const profile = new ExternalProfile();
    profile.start(externalProfileLimits([{ delta, speed, acceleration, jerk }]));
    const xs = [0];
    for (let i = 0; i < 200000 && xs[xs.length - 1] < delta; i++) xs.push(profile.step(dt, 1) * delta);
    for (let i = 0; i < rest; i++) xs.push(profile.step(dt, 1) * delta);
    return xs;
  }
  const measure = (xs: number[], dt: number): { maxV: number; maxA: number; ended: number } => {
    let prevV = 0, maxV = 0, maxA = 0;
    for (let i = 1; i < xs.length; i++) {
      const v = (xs[i] - xs[i - 1]) / dt;
      maxV = Math.max(maxV, Math.abs(v)); maxA = Math.max(maxA, Math.abs(v - prevV) / dt);
      prevV = v;
    }
    return { maxV, maxA, ended: xs[xs.length - 1] };
  };

  for (const dt of [0.01, 0.007, 0.002]) {
    it(`trapezoid (1000 mm, 400 mm/s, 100 mm/s^2, dt ${dt}): v and a hold in EVERY step, the last one included, then standstill`, () => {
      const m = measure(trace(1000, 400, 100, 0, dt), dt);
      expect(m.maxV).toBeLessThanOrEqual(400 + 1e-9);
      expect(m.maxA).toBeLessThanOrEqual(100 * (1 + 1e-9));   // the review measured 14_300 mm/s^2 here
      expect(m.ended).toBe(1000);
    });
    it(`trapezoid that never reaches full speed (short move, dt ${dt}) keeps the acceleration limit at the end`, () => {
      const m = measure(trace(30, 400, 100, 0, dt), dt);
      expect(m.maxA).toBeLessThanOrEqual(100 * (1 + 1e-9));
      expect(m.ended).toBe(30);
    });
    it(`a jerk limit without a provider degrades to the same trapezoid (dt ${dt})`, () => {
      const m = measure(trace(1000, 400, 100, 5000, dt), dt);
      expect(m.maxA).toBeLessThanOrEqual(100 * (1 + 1e-9));
      expect(m.ended).toBe(1000);
    });
    it(`rectangular (no acceleration limit): never above the speed limit, ends exactly, stays (dt ${dt})`, () => {
      const m = measure(trace(1000, 400, 0, 0, dt), dt);
      expect(m.maxV).toBeLessThanOrEqual(400 + 1e-9);
      expect(m.ended).toBe(1000);
    });
  }

  it('an IKPath rail move on the rig: the measured rail speed and acceleration include the end step', () => {
    const rig = buildRig(SIX(), { ...RAIL, speed: 400, accel: 100, useAccel: true }, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 1000 }]);
    rig.path.startPath();
    const dt = 0.01;
    const xs = [rig.rail.currentPosition];
    for (let n = 0; n < 5000 && !rig.path.PathIsFinished; n++) { rig.tick(dt); xs.push(rig.rail.currentPosition); }
    for (let n = 0; n < 5; n++) { rig.tick(dt); xs.push(rig.rail.currentPosition); }
    expect(rig.path.PathIsFinished).toBe(true);
    const m = measure(xs, dt);
    expect(m.maxV).toBeLessThanOrEqual(400 + 1e-6);
    expect(m.maxA).toBeLessThanOrEqual(100 + 1e-6);
    expect(m.ended).toBe(1000);
  });
});

describe('a moving channel with speed 0 refuses the segment by name (2.7a C, review 2397 #6)', () => {
  it('the profile helper names the channel instead of reading speed 0 as unlimited', () => {
    expect(externalProfileRefusal([{ delta: 100, speed: 0, acceleration: 0, jerk: 0 }])).toMatch(/speed 0/);
    expect(externalProfileRefusal([{ delta: 100, speed: Number.NaN, acceleration: 0, jerk: 0 }])).not.toBeNull();
    expect(externalProfileRefusal([{ delta: 0, speed: 0, acceleration: 0, jerk: 0 }])).toBeNull();   // no travel: no limit needed
    expect(externalProfileRefusal([{ delta: 100, speed: 5, acceleration: 0, jerk: 0 }])).toBeNull();
  });
  it('only the rail moves and its TargetSpeed is 0: the target is skipped by name, nothing jumps, the path goes on', () => {
    const rig = buildRig(SIX(), { ...RAIL, speed: 0 }, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 500 }, { axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }]);
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'target-skipped' && e.reason === 'external-axis-speed')).toBe(true);
    expect(rig.rail.currentPosition).toBe(0);
    expect(getProblems().some(p => /cannot run/.test(p.detail ?? ''))).toBe(true);
  });
  it('a joint with TargetSpeed 0 that has to move refuses the PTP as well', () => {
    const joints = SIX(); joints[2] = { speed: 0, accel: 100, useAccel: false };
    const rig = buildRig(joints, RAIL, [{ axisPos: [0, 0, 30, 0, 0, 0], railMm: 100 }]);
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'target-skipped' && e.reason === 'external-axis-speed')).toBe(true);
    expect(rig.joints[2].currentPosition).toBe(0);
    expect(rig.rail.currentPosition).toBe(0);
  });
});

describe('PTP without valid replay angles (2.7a B, review 2397 #4)', () => {
  const finite = (rig: ReturnType<typeof buildRig>): boolean => [...rig.joints, rig.rail].every(d => Number.isFinite(d.currentPosition));
  it('an empty AxisPos skips the target by name: no undefined destination, no NaN, the drives stay', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [], railMm: 700 }]);
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'target-skipped' && e.reason === 'no-angles')).toBe(true);
    expect(finite(rig)).toBe(true);
    expect([...rig.joints, rig.rail].map(d => d.currentPosition)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(getProblems().some(p => p.code === 'robot-ik-target-no-angles')).toBe(true);
  });
  it('a later target without angles never inherits the destination of the earlier one', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [40, 0, 0, 0, 0, 0], railMm: 300 }, { axisPos: [], railMm: 900 }]);
    rig.path.startPath();
    rig.run();
    expect(finite(rig)).toBe(true);
    expect(rig.joints[0].currentPosition).toBeCloseTo(40, 9);
    expect(rig.rail.currentPosition).toBeCloseTo(300, 9);   // not 900
    expect(rig.events.filter(e => e.type === 'target-skipped')).toHaveLength(1);
  });
  it('the LIN fallback to PTP applies the same check', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [10, 0, 0, 0, 0, 0], railMm: 0 }, { axisPos: [], railMm: 900 }]);
    (rig.path.targets[1] as RVIKTarget).InterpolationToTarget = 'Linear';
    rig.path.startPath();
    rig.run();
    expect(rig.events.some(e => e.type === 'lin-fallback')).toBe(true);
    expect(rig.events.some(e => e.type === 'target-skipped' && e.reason === 'no-angles')).toBe(true);
    expect(finite(rig)).toBe(true);
    expect(rig.rail.currentPosition).toBe(0);
  });
});

describe('ownership releases and resumes (2.7a B)', () => {
  it('after the claim on the rail is released the paused path finishes the move', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1000 }]);
    rig.path.startPath();
    rig.tick(0.01);
    const owner = {};
    claimAxes([rig.rail], owner);
    for (let i = 0; i < 20; i++) rig.tick(0.01);
    expect(rig.path.PathIsFinished).toBe(false);
    releaseAxes(owner);
    rig.run();
    expect(rig.path.PathIsFinished).toBe(true);
    expect(rig.rail.currentPosition).toBeCloseTo(1000, 9);
    expect(rig.joints[0].currentPosition).toBeCloseTo(90, 9);
  });
});
