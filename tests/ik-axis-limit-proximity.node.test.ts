// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { DriveDirection as D } from '../src/core/engine/rv-coordinate-utils';
import type { AxisAngleDrive } from '../src/core/engine/rv-axis-angle-utils';
import {
  axisLimitProximity, AXIS_LIMIT_PROXIMITY_RANGE_FRACTION,
  AXIS_LIMIT_PROXIMITY_MAX_DEG, AXIS_LIMIT_PROXIMITY_MAX_MM,
} from '../src/core/engine/rv-ik-arm-flags';

type LimitDrive = Pick<AxisAngleDrive, 'Direction' | 'UseLimits' | 'LowerLimit' | 'UpperLimit'>;
const drive = (fields: Partial<LimitDrive> = {}): LimitDrive => ({
  Direction: D.RotationZ, UseLimits: true, LowerLimit: -180, UpperLimit: 180, ...fields,
});

describe('physical drive limit proximity (plan-2664 D6, R1 #8)', () => {
  it('exports the display thresholds in physical units', () => {
    expect(AXIS_LIMIT_PROXIMITY_RANGE_FRACTION).toBe(.05);
    expect(AXIS_LIMIT_PROXIMITY_MAX_DEG).toBe(5);
    expect(AXIS_LIMIT_PROXIMITY_MAX_MM).toBe(5);
  });

  it.each([-10, -9.01, -9, -8.99, 0, 8.99, 9, 9.01, 10])('uses a strict 5 percent band in a narrow range at %s deg', value => {
    const result = axisLimitProximity([drive({ LowerLimit: -10, UpperLimit: 10 })], [value])[0];
    expect(result).toMatchObject({ axisIndex: 0, unit: 'deg', threshold: 1,
      nearLimit: Math.abs(value) > 9 });
    expect(result.lowerDistance).toBeCloseTo(Math.abs(value + 10), 12);
    expect(result.upperDistance).toBeCloseTo(Math.abs(10 - value), 12);
  });

  it.each([
    [-720, true], [-719, true], [-715, false], [-360, false], [-359, false],
    [0, false], [359, false], [360, false], [715, false], [715.1, true],
    [719, true], [720, true], [1079, false],
  ] as const)('uses the concrete multi-turn representation at %s deg, near=%s', (value, nearLimit) => {
    const result = axisLimitProximity([drive({ LowerLimit: -720, UpperLimit: 720 })], [value])[0];
    expect(result).toMatchObject({ threshold: 5, nearLimit });
    expect(result.lowerDistance).toBe(Math.abs(value + 720));
    expect(result.upperDistance).toBe(Math.abs(720 - value));
  });

  it.each([-360, -359, 359, 360])('counts real authored +/-360 deg limits at %s deg only with UseLimits', value => {
    const fields = { LowerLimit: -360, UpperLimit: 360 };
    const [active, inactive] = axisLimitProximity([drive(fields), drive({ ...fields, UseLimits: false })], [value, value]);
    expect(active.nearLimit).toBe(true);
    expect(inactive).toEqual({ axisIndex: 1, unit: 'deg', lowerDistance: null,
      upperDistance: null, threshold: null, nearLimit: false });
  });

  it.each([
    [-Infinity, 100, 96, null, 4, true],
    [-Infinity, 100, 95, null, 5, false],
    [-100, Infinity, -96, 4, null, true],
    [-100, Infinity, -95, 5, null, false],
    [-Infinity, 100, -260, null, 360, false],
    [-100, Infinity, 260, 360, null, false],
  ] as const)('counts only the finite side of [%s,%s] at %s', (LowerLimit, UpperLimit, value, lowerDistance, upperDistance, nearLimit) => {
    expect(axisLimitProximity([drive({ LowerLimit, UpperLimit })], [value])[0])
      .toEqual({ axisIndex: 0, unit: 'deg', lowerDistance, upperDistance, threshold: 5, nearLimit });
  });

  it.each([42, 42.001, 402])('handles a fixed physical stop without fabricating a range at %s deg', value => {
    const result = axisLimitProximity([drive({ LowerLimit: 42, UpperLimit: 42 })], [value])[0];
    expect(result).toMatchObject({ threshold: 0, nearLimit: value === 42 });
    expect(result.lowerDistance).toBe(Math.abs(value - 42));
    expect(result.upperDistance).toBe(Math.abs(value - 42));
  });

  it('preserves axis order and measures an external rail in physical mm without wrapping', () => {
    const axes = [drive({ UseLimits: false }), drive({ Direction: D.LinearX, LowerLimit: 0, UpperLimit: 1000 })];
    const values = [179, 999], before = structuredClone({ axes, values });
    expect(axisLimitProximity(axes, values)).toEqual([
      { axisIndex: 0, unit: 'deg', lowerDistance: null, upperDistance: null, threshold: null, nearLimit: false },
      { axisIndex: 1, unit: 'mm', lowerDistance: 999, upperDistance: 1, threshold: 5, nearLimit: true },
    ]);
    expect(axisLimitProximity(axes, [179, 639])[1]).toMatchObject({ upperDistance: 361, nearLimit: false });
    expect(axisLimitProximity(axes, [179, 995])[1].nearLimit).toBe(false);
    expect({ axes, values }).toEqual(before);
    const narrowRail = drive({ Direction: D.LinearZ, LowerLimit: 0, UpperLimit: 20 });
    expect(axisLimitProximity([narrowRail], [.9])[0]).toMatchObject({ unit: 'mm', threshold: 1, nearLimit: true });
    expect(axisLimitProximity([narrowRail], [1])[0].nearLimit).toBe(false);
    const oneSidedRail = drive({ Direction: D.LinearY, LowerLimit: -Infinity, UpperLimit: 1000 });
    expect(axisLimitProximity([oneSidedRail], [999])[0]).toMatchObject({ unit: 'mm', lowerDistance: null, upperDistance: 1, nearLimit: true });
  });

  it('does not invent warnings for inactive, unbounded, reversed or missing/nonfinite values', () => {
    for (const axis of [drive({ UseLimits: false }), drive({ LowerLimit: -Infinity, UpperLimit: Infinity }),
      drive({ LowerLimit: 180, UpperLimit: -180 })]) {
      expect(axisLimitProximity([axis], [179])[0]).toMatchObject({ threshold: null, nearLimit: false });
    }
    for (const values of [[], [NaN], [Infinity], [-Infinity]]) {
      expect(axisLimitProximity([drive()], values)[0]).toMatchObject({ lowerDistance: null, upperDistance: null, nearLimit: false });
    }
    expect(axisLimitProximity([], [])).toEqual([]);
  });
});
