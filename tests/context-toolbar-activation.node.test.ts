// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { CONTEXT_DWELL_MS, dwellComplete, isContextDrag, pointInHoldZone, pointInSafeTriangle } from '../src/core/hmi/context-toolbar-activation';

const bar = { left: 300, right: 700, top: 600, bottom: 670 };

describe('context toolbar activation geometry and timing', () => {
  it('requires the full dwell threshold measured from the new object', () => {
    expect(CONTEXT_DWELL_MS).toBe(220);
    expect(dwellComplete(1000, 1219)).toBe(false);
    expect(dwellComplete(1000, 1220)).toBe(true);
    expect(dwellComplete(1000, 1500)).toBe(true);
    expect(dwellComplete(1100, 1220)).toBe(false);
  });

  it('includes the apex, base and edges of the safe triangle', () => {
    const apex = { x: 500, y: 200 };
    for (const point of [apex, { x: 500, y: 400 }, { x: 400, y: 400 }, { x: 300, y: 600 }, { x: 700, y: 600 }]) {
      expect(pointInSafeTriangle(point, apex, bar)).toBe(true);
    }
    for (const point of [{ x: 399, y: 400 }, { x: 601, y: 400 }, { x: 500, y: 199 }, { x: 500, y: 601 }]) {
      expect(pointInSafeTriangle(point, apex, bar)).toBe(false);
    }
  });

  it('handles an off-centre apex, an apex below the bar, and a degenerate triangle', () => {
    expect(pointInSafeTriangle({ x: 300, y: 400 }, { x: 100, y: 200 }, bar)).toBe(true);
    expect(pointInSafeTriangle({ x: 199, y: 400 }, { x: 100, y: 200 }, bar)).toBe(false);
    expect(pointInSafeTriangle({ x: 500, y: 600 }, { x: 500, y: 600 }, bar)).toBe(false);
    expect(pointInSafeTriangle({ x: 500, y: 650 }, { x: 500, y: 700 }, bar)).toBe(true);
    expect(pointInSafeTriangle({ x: 500, y: 701 }, { x: 500, y: 700 }, bar)).toBe(false);
  });

  it('extends the hold zone 110 px upward and 24 px sideways, including the bar', () => {
    for (const point of [{ x: 276, y: 490 }, { x: 724, y: 670 }, { x: 500, y: 640 }]) {
      expect(pointInHoldZone(point, bar)).toBe(true);
    }
    for (const point of [{ x: 275, y: 600 }, { x: 725, y: 600 }, { x: 500, y: 489 }, { x: 500, y: 671 }]) {
      expect(pointInHoldZone(point, bar)).toBe(false);
    }
  });

  it('retains the flipped solution panel hold margin independently of the bottom bar', () => {
    const panel = { left: 280, right: 540, top: 250, bottom: 550 };
    const besideRow = { x: 276, y: 400 };
    expect(pointInHoldZone(besideRow, bar)).toBe(false);
    expect(pointInHoldZone(besideRow, panel)).toBe(true);
    expect(pointInHoldZone({ x: 255, y: 400 }, panel)).toBe(false);
  });

  it('treats only movement greater than 4 px as a camera drag', () => {
    const down = { x: 10, y: 20 };
    expect(isContextDrag(down, down)).toBe(false);
    expect(isContextDrag(down, { x: 14, y: 20 })).toBe(false);
    expect(isContextDrag(down, { x: 14.01, y: 20 })).toBe(true);
    expect(isContextDrag(down, { x: 13, y: 23 })).toBe(true);
  });
});
