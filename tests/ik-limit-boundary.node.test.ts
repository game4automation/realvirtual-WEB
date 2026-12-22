// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { limitFeasibleAngle } from '../src/core/engine/rv-axis-angle-utils';
import { normalizedSolution } from '../src/core/engine/rv-ik-solution-utils';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';

describe('limit representation at half turns', () => {
  const drive = { Direction: DriveDirection.RotationX, UseLimits: true, LowerLimit: -180, UpperLimit: 180, currentPosition: 0 };
  it.each([180, -180])('preserves raw %s on an exact tie, including normalizedSolution', raw => {
    expect(limitFeasibleAngle(raw, 0, drive)).toBe(raw);
    expect(normalizedSolution([[raw]], 0, [0], [drive])).toEqual([raw]);
    expect(limitFeasibleAngle(raw, 20, drive)).toBe(180);
    expect(limitFeasibleAngle(raw, -20, drive)).toBe(-180);
  });
  it('chooses the nearest feasible representation even many turns away', () => {
    expect(limitFeasibleAngle(-307, 0, { ...drive, LowerLimit: -190, UpperLimit: 190 })).toBe(53);
    expect(limitFeasibleAngle(53, 0, { ...drive, LowerLimit: 3600, UpperLimit: 3700 })).toBe(3653);
    expect(limitFeasibleAngle(180, 0, { ...drive, UpperLimit: 179 })).toBe(-180);
    expect(limitFeasibleAngle(180, 0, { ...drive, LowerLimit: -179, UpperLimit: 179 })).toBeNull();
  });
});
