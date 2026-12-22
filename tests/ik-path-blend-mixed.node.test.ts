// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
// plan-2502 T1/T3/T6: written before the implementation; wrapper executes the RED/GREEN runs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as blend from '../src/core/engine/rv-ik-path-blend';
import { resolveAxisPositions } from '../src/core/engine/rv-axis-angle-utils';
import { DriveDirection } from '../src/core/engine/rv-drive';
import type { Vec3 } from '../src/core/engine/rv-robot-fk';

afterEach(() => vi.restoreAllMocks());
const circle = (turns: number) => (u: number): Vec3 =>
  [100 * Math.sin(2 * Math.PI * turns * u), 100 * (1 - Math.cos(2 * Math.PI * turns * u)), 0];

describe('plan-2502 PTP geometry', () => {
  it('T1 adaptively bounds FK chord error below 0.1 mm and finds the last sphere entry', () => {
    const leg = blend.sampleBlendLeg(circle(2));
    expect(leg).not.toBeNull();
    expect(leg!.length).toBeLessThanOrEqual(1024);
    for (let i = 1; i < leg!.length; i++) {
      const a = leg![i - 1], b = leg![i], mid = circle(2)((a.u + b.u) / 2);
      expect(Math.hypot(...mid.map((v, k) => v - (a.tcp[k] + b.tcp[k]) / 2))).toBeLessThan(0.1);
    }
    const fraction = blend.blendSphereFraction(leg!, [0, 0, 0], 25, true);
    const expected = Math.asin(25 / 200) / (2 * Math.PI);
    expect(fraction).toBeCloseTo(expected, 4);
    expect(Math.abs(Math.hypot(...circle(2)(1 - fraction)) - 25)).toBeLessThan(0.1);
  });

  it('T1 preserves exact entries on unequal straight reference legs', () => {
    const kind = 'ptp-ptp';
    const incoming = blend.sampleBlendLeg((u: number) => [-100 * (1 - u), 0, 0])!;
    const outgoing = blend.sampleBlendLeg((u: number) => [0, 200 * u, 0])!;
    const corner = blend.blendSphereCorner(kind, incoming, outgoing, [0, 0, 0], 25);
    expect(corner).toEqual({ kind, mm: 25, fractionPred: 0.25, fractionSucc: 0.125 });
    expect(corner.fractionPred * 100).toBe(corner.fractionSucc * 200);
  });

  it.each(['ptp-ptp', 'lin-ptp', 'ptp-lin'] as const)('T1 %s preserves entries on its own LIN/PTP geometry', kind => {
    const incoming = (u: number): Vec3 => kind === 'lin-ptp' ? [-120 * (1 - u), 0, 0]
      : [-100 * Math.sin(Math.PI * (1 - u) / 2), 100 * (1 - Math.cos(Math.PI * (1 - u) / 2)), 0];
    const outgoing = (u: number): Vec3 => kind === 'ptp-lin' ? [0, 0, 240 * u]
      : [0, 100 * (1 - Math.cos(Math.PI * u / 3)), 100 * Math.sin(Math.PI * u / 3)];
    const pred = blend.sampleBlendLeg(incoming)!, succ = blend.sampleBlendLeg(outgoing)!;
    const corner = blend.blendSphereCorner(kind, pred, succ, [0, 0, 0], 25);
    const arc = (leg: readonly blend.BlendLegSample[], u: number) => {
      const i = Math.max(1, leg.findIndex(s => s.u >= u)), a = leg[i - 1], b = leg[i];
      return a.arcMm + (b.arcMm - a.arcMm) * (u - a.u) / (b.u - a.u);
    };
    const predMm = pred.at(-1)!.arcMm - arc(pred, 1 - corner.fractionPred);
    const succMm = arc(succ, corner.fractionSucc);
    expect(corner.kind).toBe(kind);
    expect(predMm).toBeCloseTo(corner.mm, 8); expect(succMm).toBeCloseTo(corner.mm, 8);
    expect(Math.abs(Math.hypot(...incoming(1 - corner.fractionPred)) - 25)).toBeLessThan(0.1);
    expect(Math.abs(Math.hypot(...outgoing(corner.fractionSucc)) - 25)).toBeLessThan(0.1);
    if (kind === 'ptp-ptp') {
      expect(corner.mm).toBeGreaterThan(25);
      expect(corner.mm).toBeCloseTo(200 * Math.asin(25 / 200), 2);
      expect(corner.fractionPred).toBeCloseTo(corner.fractionSucc * 2 / 3, 4);
    } else if (kind === 'lin-ptp') {
      expect(corner.mm).toBeCloseTo(25, 8); expect(corner.fractionPred).toBeCloseTo(25 / 120, 8);
      expect(corner.fractionSucc).toBeCloseTo(25 / (100 * Math.PI / 3), 4);
    } else {
      expect(corner.mm).toBeCloseTo(25, 8); expect(corner.fractionSucc).toBeCloseTo(25 / 240, 8);
      expect(corner.fractionPred).toBeCloseTo(25 / (100 * Math.PI / 2), 4);
    }
  });

  it('T7 refuses sampling that cannot meet tolerance within 1024 points', () => {
    expect(blend.sampleBlendLeg(circle(10000))).toBeNull();
  });

  it('E4 measures a PTP action zone along TCP arc length, including a returning path', () => {
    const leg = blend.sampleBlendLeg(circle(1))!;
    expect(leg.at(-1)!.arcMm).toBeGreaterThan(628);
    expect(leg.at(-1)!.arcMm).toBeLessThan(629);
    expect(blend.blendSphereFraction(leg, [0, 0, 0], 25, true)).toBeLessThan(0.05);
  });
});

describe('plan-2502 sequential, feasible setpoints', () => {
  const drive = { Direction: DriveDirection.RotationZ, currentPosition: 0,
    UseLimits: false, LowerLimit: 0, UpperLimit: 360 };
  it('T3 develops each target from the predicted previous endpoint', () => {
    const first = resolveAxisPositions([350], [drive], [], [350])!;
    const second = resolveAxisPositions([10], [drive], [], first)!;
    expect(second).toEqual([370]);
    expect(blend.blendJointSequence([[350], [10], [30]], [drive], [350])).toEqual([[350], [370], [390]]);
  });
  it('T3 respects [0,360]: 350 to 10 takes the long feasible path', () => {
    expect(blend.blendJointSequence([[350], [10]], [{ ...drive, UseLimits: true }], [350])).toEqual([[350], [10]]);
  });
  it('T6 compares feasible setpoints directly, without hiding a limit winding modulo 360', () => {
    expect(blend.blendConfigurationMatches([370], [370])).toBe(true);
    expect(blend.blendConfigurationMatches([10], [370])).toBe(false);
    expect(blend.blendConfigurationMatches([100, 0], [100, 31])).toBe(false);
    expect(blend.blendConfigurationMatches([100, 0], [100, 30])).toBe(true);
  });
});
