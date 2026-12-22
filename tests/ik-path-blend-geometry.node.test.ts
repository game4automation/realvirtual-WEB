// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2389 P1b: tangent distances and the action-sphere pre-check, in mm.
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { blendCorner } from '../src/core/engine/rv-ik-path-blend';

const corner = (degrees: number, leg = 1000, radius = 25) => {
  const a = degrees * Math.PI / 180;
  return blendCorner([leg, 0, 0], [0, 0, 0], [leg * Math.cos(a), leg * Math.sin(a), 0], radius);
};

describe('blendCorner', () => {
  it.each([
    [30, 93.301270189, 'action-zone-not-entered'],
    [90, 25, null],
    [150, 6.698729811, null],
  ] as const)('interior angle %s degrees uses R / tan(alpha/2)', (angle, distance, reason) => {
    const result = corner(angle);
    expect(result.d).toBeCloseTo(distance, 6);
    expect(result.d).toBeCloseTo(25 / Math.tan(angle * Math.PI / 360), 9);
    expect(result.capped).toBe(false);
    expect(result.reason).toBe(reason);
  });

  it('caps a 25 mm right-angle blend on 40 mm legs to 0.45 of the shorter leg', () => {
    const result = corner(90, 40);
    expect(result.d).toBeCloseTo(18, 9);
    expect(result.capped).toBe(true);
    expect(result.reason).toBeNull();
    expect(blendCorner([40, 0, 0], [0, 0, 0], [0, 100, 0], 25).d).toBeCloseTo(18, 9);
  });

  it('recognizes a straight line (180 degrees) and a reversal (0 degrees)', () => {
    expect(corner(180)).toMatchObject({ d: 0, reason: 'collinear' });
    expect(corner(0).reason).toBe('reversal');
  });

  it('uses the stand-in arc closest approach r * (1/sin(alpha/2) - 1)', () => {
    for (const angle of [30, 90, 150]) {
      const result = corner(angle), half = angle * Math.PI / 360;
      const r = result.d * Math.tan(half);
      expect(result.minZoneDistance).toBeCloseTo(r * (1 / Math.sin(half) - 1), 9);
    }
    expect(corner(90).minZoneDistance).toBeCloseTo(10.355339059, 6);
    const capped = corner(90, 40);
    expect(capped.minZoneDistance).toBeCloseTo(18 * (Math.SQRT2 - 1), 9);
  });
});
