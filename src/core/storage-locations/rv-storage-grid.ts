// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lengths are local raster millimetres; no scene-axis mapping belongs here. */
export interface StorageGridConfig {
  aisles: number; columns: number; levels: number; sides: 1 | 2;
  aislePitch: number; columnPitch: number; levelPitch: number;
  firstColumnOffset: number; firstLevelOffset: number; sideDepth: number;
}
export interface StorageCoordinate { group: number; side: number; column: number; level: number }
export type GridError = 'InvalidConfig' | 'IndexOutOfRange' | 'InvalidCoordinate' | 'InvalidLabel';
export function validateGrid(c: StorageGridConfig): 'InvalidConfig' | null {
  for (const [v, min, max] of [
    [c.aisles, 1, 50], [c.columns, 1, 200], [c.levels, 1, 60], [c.sides, 1, 2],
  ]) if (!Number.isInteger(v) || v < min || v > max) return 'InvalidConfig';
  for (const [v, min, max] of [
    [c.aislePitch, 1, 100000], [c.columnPitch, 1, 100000], [c.levelPitch, 1, 100000],
    [c.firstColumnOffset, 0, 1000000], [c.firstLevelOffset, 0, 1000000], [c.sideDepth, 0, 5000],
  ]) if (!Number.isFinite(v) || v < min || v > max) return 'InvalidConfig';
  return null;
}
export function gridCapacity(c: StorageGridConfig): number | GridError {
  return validateGrid(c) ?? c.aisles * c.sides * c.columns * c.levels;
}
/** Half-open index range [start, end) for a group. */
export function gridGroupRange(c: StorageGridConfig, group: number): { start: number; end: number; count: number } | GridError {
  if (validateGrid(c)) return 'InvalidConfig';
  if (!Number.isInteger(group) || group < 0 || group >= c.aisles) return 'InvalidCoordinate';
  const count = c.sides * c.columns * c.levels;
  return { start: group * count, end: (group + 1) * count, count };
}
export function gridIndex(c: StorageGridConfig, p: StorageCoordinate): number | GridError {
  if (validateGrid(c)) return 'InvalidConfig';
  for (const [v, max] of [[p.group, c.aisles], [p.side, c.sides], [p.column, c.columns], [p.level, c.levels]]) {
    if (!Number.isInteger(v) || v < 0 || v >= max) return 'InvalidCoordinate';
  }
  return ((p.group * c.sides + p.side) * c.columns + p.column) * c.levels + p.level;
}
export function gridCoordinate(c: StorageGridConfig, slot: number): StorageCoordinate | GridError {
  const capacity = gridCapacity(c);
  if (typeof capacity === 'string') return capacity;
  if (!Number.isInteger(slot) || slot < 0 || slot >= capacity) return 'IndexOutOfRange';
  const level = slot % c.levels;
  slot = Math.floor(slot / c.levels);
  const column = slot % c.columns;
  slot = Math.floor(slot / c.columns);
  return { group: Math.floor(slot / c.sides), side: slot % c.sides, column, level };
}
export function gridPosition(c: StorageGridConfig, slot: number): { along: number; up: number; depth: number } | GridError {
  const p = gridCoordinate(c, slot);
  if (typeof p === 'string') return p;
  return { along: c.firstColumnOffset + p.column * c.columnPitch,
    up: c.firstLevelOffset + p.level * c.levelPitch,
    depth: p.group * c.aislePitch + (p.side === 0 ? -c.sideDepth : c.sideDepth) };
}
export function gridLabel(c: StorageGridConfig, slot: number): string {
  const p = gridCoordinate(c, slot);
  if (typeof p === 'string') return p;
  return `A${p.group + 1}-C${String(p.column + 1).padStart(2, '0')}-L${String(p.level + 1).padStart(2, '0')}-S${p.side + 1}`;
}
export function parseGridLabel(c: StorageGridConfig, label: string): number | GridError {
  if (validateGrid(c)) return 'InvalidConfig';
  const m = /^A([1-9]\d*)-C(\d{2,})-L(\d{2,})-S([12])$/.exec(label);
  if (!m) return 'InvalidLabel';
  const slot = gridIndex(c, { group: +m[1] - 1, column: +m[2] - 1, level: +m[3] - 1, side: +m[4] - 1 });
  return typeof slot === 'number' && gridLabel(c, slot) === label ? slot : 'InvalidLabel';
}
