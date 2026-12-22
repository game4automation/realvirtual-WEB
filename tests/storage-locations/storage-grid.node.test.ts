// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { gridCapacity, gridCoordinate, gridGroupRange, gridIndex, gridLabel, gridPosition, parseGridLabel, validateGrid, type StorageGridConfig } from '../../src/core/storage-locations/rv-storage-grid';

export const GRID: StorageGridConfig = { aisles: 4, columns: 10, levels: 6, sides: 2,
  aislePitch: 4000, columnPitch: 1900, levelPitch: 1600, firstColumnOffset: 1900, firstLevelOffset: 0, sideDepth: 1200 };
describe('storage raster', () => {
  it('roundtrips every coordinate and label including the singleton', () => {
    for (const c of [GRID, { ...GRID, aisles: 1, columns: 1, levels: 1, sides: 1 as const }]) {
      const n = gridCapacity(c) as number;
      for (let i = 0; i < n; i++) {
        const p = gridCoordinate(c, i);
        if (typeof p === 'string') throw new Error(p);
        expect(gridIndex(c, p)).toBe(i);
        expect(parseGridLabel(c, gridLabel(c, i))).toBe(i);
      }
    }
    expect(gridCapacity(GRID)).toBe(480);
    expect(gridGroupRange(GRID, 2)).toEqual({ start: 240, end: 360, count: 120 });
    expect(gridLabel(GRID, 158)).toBe('A2-C07-L03-S1');
  });
  it('matches independently calculated corners on both sides', () => {
    expect(gridPosition(GRID, 0)).toEqual({ along: 1900, up: 0, depth: -1200 });
    expect(gridPosition(GRID, 59)).toEqual({ along: 19000, up: 8000, depth: -1200 });
    expect(gridPosition(GRID, 60)).toEqual({ along: 1900, up: 0, depth: 1200 });
    expect(gridPosition(GRID, 419)).toEqual({ along: 19000, up: 8000, depth: 10800 });
    expect(gridPosition(GRID, 479)).toEqual({ along: 19000, up: 8000, depth: 13200 });
  });
  it('rejects invalid configuration and addresses without throwing', () => {
    for (const patch of [{ aisles: 0 }, { aisles: 51 }, { columns: 201 }, { levels: 61 },
      { columns: 1.5 }, { sides: 3 }, { columnPitch: 0 }, { aislePitch: 100001 },
      { levelPitch: NaN }, { firstLevelOffset: -1 }, { firstColumnOffset: 1000001 }, { sideDepth: 5001 }]) {
      const c = { ...GRID, ...patch } as StorageGridConfig;
      expect(validateGrid(c)).toBe('InvalidConfig');
      expect(gridPosition(c, 0)).toBe('InvalidConfig');
    }
    expect(gridCoordinate(GRID, 480)).toBe('IndexOutOfRange');
    expect(gridCoordinate(GRID, -1)).toBe('IndexOutOfRange');
    expect(gridIndex(GRID, { group: 4, column: 0, level: 0, side: 0 })).toBe('InvalidCoordinate');
    expect(parseGridLabel(GRID, 'A0-C00-L00-S0')).toBe('InvalidLabel');
    expect(parseGridLabel(GRID, 'A1-C001-L01-S1')).toBe('InvalidLabel');
  });
});
