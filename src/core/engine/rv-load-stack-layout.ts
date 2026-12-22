// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MUDataJson, MUDataPath } from './rv-mu-data-doc-types';
import { getAtPath, parseMuDataPath } from './rv-mu-data-path';
import { RVLoadStack } from './rv-load-stack';
import { readSizeExtents } from './rv-coordinate-utils';

/** Mathematical local frame: length, width, height, all in mm (not serialized XYZ).
 * The consumer maps this frame and converts Offset once at the scene boundary.
 * Offset denotes the centre of the bottom face of the first layer.
 * No pallet fitting or packing: the authored grid may overhang the pallet.
 */
export interface LoadStackLayout {
  cartonSize: readonly [number, number, number];
  offset: readonly [number, number, number];
  rows: number;
  columns: number;
  gap: number;
  layerGap: number;
  maxCount: number;
}

export interface LoadStackDataPaths {
  count: MUDataPath;
  /** null disables the list lookup; paths are parsed once by the caller. */
  items: MUDataPath | null;
  key: MUDataPath;
}

/** Shared by the drawing and inspector; Offset is already in the runtime frame. */
export function loadStackLayout(config: RVLoadStack): LoadStackLayout {
  const { length, width, height } = readSizeExtents(config.CartonSize, RVLoadStack.schema.CartonSize.sizeExtents);
  return {
    cartonSize: [length, width, height],
    offset: [config.Offset.x, config.Offset.z, config.Offset.y],
    rows: config.Rows, columns: config.Columns, gap: config.Gap,
    layerGap: config.LayerGap, maxCount: config.MaxCount,
  };
}

export function loadStackDataPaths(config: Pick<RVLoadStack, 'CountPath' | 'ItemsPath' | 'KeyPath'>): LoadStackDataPaths | null {
  const count = parseMuDataPath(config.CountPath), key = parseMuDataPath(config.KeyPath);
  const items = config.ItemsPath === '' ? null : parseMuDataPath(config.ItemsPath);
  return count.ok && key.ok && (items === null || items.ok)
    ? { count: count.segments, key: key.segments, items: items?.segments ?? null } : null;
}

interface LoadStackDemand { requested: number; noQuantity: boolean }
export interface LoadStackArticle { key: string | undefined; count: number }
export interface LoadStackSummary extends LoadStackDemand {
  drawn: number;
  capacity: number;
  layers: number;
  totalLayers: number;
  /** Consecutive runs retain the exact drawing order, including A / B / A. */
  segments: LoadStackArticle[];
  /** Totals in order of first appearance. */
  articles: LoadStackArticle[];
}

/** Caller-owned buffers; only the returned prefix is valid after a write. */
export interface LoadStackBuffers {
  /** Packed length/width/height centres, three numbers per carton. */
  positions: Float32Array | Float64Array;
  /** Radians about the height axis; always zero for the regular grid. */
  rotations: Float32Array | Float64Array;
  /** undefined selects the consumer's default colour. */
  keys: (string | undefined)[];
}

function quantity(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function validLayout(layout: LoadStackLayout): boolean {
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(layout.cartonSize[i]) || layout.cartonSize[i] < 10 || layout.cartonSize[i] > 2000
      || !Number.isFinite(layout.offset[i]) || Math.abs(layout.offset[i]) > 5000) return false;
  }
  return Number.isInteger(layout.rows) && layout.rows >= 1 && layout.rows <= 20
    && Number.isInteger(layout.columns) && layout.columns >= 1 && layout.columns <= 20
    && Number.isInteger(layout.maxCount) && layout.maxCount >= 1 && layout.maxCount <= 500
    && Number.isFinite(layout.gap) && layout.gap >= 0 && layout.gap <= 200
    && Number.isFinite(layout.layerGap) && layout.layerGap >= 0 && layout.layerGap <= 200;
}

/** Deterministic row-major grid, bottom layer first; no allocations or scene objects.
 * Invalid configuration draws nothing. Undersized buffers are a caller error.
 */
export function writeLoadStackLayout(layout: LoadStackLayout, count: number, out: LoadStackBuffers): number {
  if (!validLayout(layout)) return 0;
  const n = Math.min(quantity(count), layout.maxCount);
  if (out.positions.length < n * 3 || out.rotations.length < n || out.keys.length < n) {
    throw new RangeError('LoadStack output buffers are too small.');
  }
  const perLayer = layout.rows * layout.columns;
  for (let k = 0; k < n; k++) {
    const within = k % perLayer;
    out.positions[k * 3] = layout.offset[0]
      + (within % layout.columns - (layout.columns - 1) / 2) * (layout.cartonSize[0] + layout.gap);
    out.positions[k * 3 + 1] = layout.offset[1]
      + (Math.floor(within / layout.columns) - (layout.rows - 1) / 2) * (layout.cartonSize[1] + layout.gap);
    out.positions[k * 3 + 2] = layout.offset[2] + layout.cartonSize[2] / 2
      + Math.floor(k / perLayer) * (layout.cartonSize[2] + layout.layerGap);
    out.rotations[k] = 0;
  }
  return n;
}

/** Resolve count and article order without copying JSON or allocating per carton.
 * A list (even empty) takes precedence. Invalid entries contribute zero cartons;
 * positive fractional quantities round down, strings are never coerced.
 */
export function writeLoadStackData(
  layout: LoadStackLayout, data: MUDataJson, paths: LoadStackDataPaths, out: LoadStackBuffers,
  demand?: LoadStackDemand,
): number {
  if (!validLayout(layout)) return 0;
  // Validate capacity before touching either output, including the key buffer.
  if (out.positions.length < layout.maxCount * 3 || out.rotations.length < layout.maxCount
    || out.keys.length < layout.maxCount) throw new RangeError('LoadStack output buffers are too small.');
  const items = paths.items === null ? undefined : getAtPath(data, paths.items);
  let count = 0;
  if (Array.isArray(items)) {
    for (let i = 0; i < items.length && (demand || count < layout.maxCount); i++) {
      const item = items[i];
      const value = getAtPath(item, paths.count);
      const requested = quantity(value);
      if (demand) {
        demand.requested += requested;
        demand.noQuantity ||= typeof value !== 'number' || !Number.isFinite(value);
      }
      const n = Math.min(requested, layout.maxCount - count);
      const key = getAtPath(item, paths.key);
      for (let end = count + n; count < end; count++) out.keys[count] = typeof key === 'string' ? key : undefined;
    }
  } else {
    const value = getAtPath(data, paths.count);
    const requested = quantity(value);
    if (demand) {
      demand.requested = requested;
      demand.noQuantity = typeof value !== 'number' || !Number.isFinite(value);
    }
    count = Math.min(requested, layout.maxCount);
    const key = getAtPath(data, paths.key);
    for (let i = 0; i < count; i++) out.keys[i] = typeof key === 'string' ? key : undefined;
  }
  return writeLoadStackLayout(layout, count, out);
}

/** On-demand readout of exactly the writer's active prefix, never a second count parser. */
export function summarizeLoadStackData(
  layout: LoadStackLayout, data: MUDataJson, paths: LoadStackDataPaths | null,
): LoadStackSummary {
  const capacity = validLayout(layout) ? layout.maxCount : 0;
  const summary: LoadStackSummary = {
    drawn: 0, capacity, requested: 0, noQuantity: paths === null,
    layers: 0, totalLayers: capacity ? Math.ceil(capacity / (layout.rows * layout.columns)) : 0,
    segments: [], articles: [],
  };
  const out: LoadStackBuffers = {
    positions: new Float64Array(capacity * 3), rotations: new Float32Array(capacity), keys: new Array(capacity),
  };
  if (paths) summary.drawn = writeLoadStackData(layout, data, paths, out, summary);
  summary.layers = capacity ? Math.ceil(summary.drawn / (layout.rows * layout.columns)) : 0;
  const articles = new Map<string | undefined, LoadStackArticle>();
  for (let i = 0; i < summary.drawn; i++) {
    const key = out.keys[i];
    const last = summary.segments.at(-1);
    if (last && last.key === key) last.count++;
    else summary.segments.push({ key, count: 1 });
    const article = articles.get(key);
    if (article) article.count++;
    else {
      const entry = { key, count: 1 };
      articles.set(key, entry); summary.articles.push(entry);
    }
  }
  return summary;
}
