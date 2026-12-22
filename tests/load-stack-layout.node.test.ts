// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { unityPositionToGltf } from '../src/core/engine/rv-coordinate-utils';
import { summarizeLoadStackData, writeLoadStackData, writeLoadStackLayout, type LoadStackLayout, type LoadStackBuffers } from '../src/core/engine/rv-load-stack-layout';
import type { MUDataJson } from '../src/core/engine/rv-mu-data-doc-types';

const layout: LoadStackLayout = {
  cartonSize: [400, 300, 250], offset: [0, 0, 144], rows: 2, columns: 4,
  gap: 5, layerGap: 0, maxCount: 24,
};
const paths = { count: ['qty'], items: ['items'], key: ['sku'] };
function buffers(capacity = 24): LoadStackBuffers {
  return { positions: new Float64Array(capacity * 3), rotations: new Float64Array(capacity), keys: new Array(capacity) };
}
function position(out: LoadStackBuffers, k: number): number[] {
  return Array.from(out.positions.subarray(k * 3, k * 3 + 3));
}

describe('LoadStack pure layout (plan-2477, 9.1)', () => {
  it('matches hand-calculated layer, row and column centres for all 24 slots', () => {
    const out = buffers();
    expect(writeLoadStackLayout(layout, 24, out)).toBe(24);
    const xs = [-607.5, -202.5, 202.5, 607.5];
    const ys = [-152.5, 152.5];
    const zs = [269, 519, 769];
    let k = 0;
    for (const z of zs) for (const y of ys) for (const x of xs) {
      expect(position(out, k)).toEqual([x, y, z]);
      expect(out.rotations[k++]).toBe(0);
    }
  });

  it('maps the mathematical frame through Unity to the glTF local frame', () => {
    const out = buffers();
    writeLoadStackLayout({ ...layout, offset: [100, 200, 144] }, 9, out);
    // length/width/height -> Unity X/Z/Y, then the shared boundary conversion.
    const first = unityPositionToGltf(out.positions[0], out.positions[2], out.positions[1]);
    expect(first.toArray()).toEqual([507.5, 269, 47.5]);
    const nextLayer = unityPositionToGltf(out.positions[24], out.positions[26], out.positions[25]);
    expect(nextLayer.toArray()).toEqual([507.5, 519, 47.5]);
  });

  it('handles a single slot per layer, independent layer gap and nonzero offset', () => {
    const out = buffers();
    writeLoadStackLayout({ ...layout, rows: 1, columns: 1, layerGap: 20, offset: [10, -20, 30] }, 2, out);
    expect(position(out, 0)).toEqual([10, -20, 155]);
    expect(position(out, 1)).toEqual([10, -20, 425]);
  });

  it.each([[0, 0], [1, 1], [17, 17], [24, 24], [30, 24], [2.9, 2], [-1, 0], [NaN, 0], [Infinity, 0]])(
    'caps quantity %s to %s', (qty, expected) => {
      const out = buffers();
      expect(writeLoadStackData(layout, { sku: 'A', qty }, paths, out)).toBe(expected);
      expect(out.keys.slice(0, expected)).toEqual(new Array(expected).fill('A'));
    },
  );

  it('retains article order and caps mixed totals, including part of the final article', () => {
    const out = buffers();
    const data = { qty: 1, items: [{ sku: 'A', qty: 9 }, { sku: 'B', qty: 20 }, { sku: 'C', qty: 5 }] };
    const before = structuredClone(data);
    expect(writeLoadStackData(layout, data, paths, out)).toBe(24);
    expect(out.keys).toEqual([...new Array(9).fill('A'), ...new Array(15).fill('B')]);
    expect(position(out, 9)).toEqual([-202.5, -152.5, 519]);
    expect(data).toEqual(before);
  });

  it.each<MUDataJson>([null, {}, [], { qty: '4' }, { qty: -2 }, { qty: true }, { qty: 24, items: [] },
    { items: [null, {}, { qty: '3' }, { qty: -1 }] }])('draws nothing for missing or invalid quantities: %j', data => {
    expect(writeLoadStackData(layout, data, paths, buffers())).toBe(0);
  });

  it('uses fallback keys, skips invalid entries and falls back for a non-list items value', () => {
    const out = buffers();
    expect(writeLoadStackData(layout, { items: [null, { qty: 2 }, { qty: 1, sku: 42 }, { qty: 1, sku: 'unknown' }] }, paths, out)).toBe(4);
    expect(out.keys.slice(0, 4)).toEqual([undefined, undefined, undefined, 'unknown']);
    expect(writeLoadStackData(layout, { qty: 3, sku: 'B', items: {} }, paths, out)).toBe(3);
    expect(out.keys.slice(0, 3)).toEqual(['B', 'B', 'B']);
  });

  it('accepts pre-parsed nested paths and an explicitly disabled items path', () => {
    const out = buffers();
    expect(writeLoadStackData(layout, { order: { n: 2 }, article: { key: 'A' }, items: [] },
      { count: ['order', 'n'], items: null, key: ['article', 'key'] }, out)).toBe(2);
    expect(out.keys.slice(0, 2)).toEqual(['A', 'A']);
  });

  it('reuses buffers, writes only the active prefix and produces identical repeated output', () => {
    const out = buffers();
    const positions = out.positions;
    const rotations = out.rotations;
    const keys = out.keys;
    writeLoadStackData(layout, { qty: 24, sku: 'A' }, paths, out);
    const full = Array.from(positions);
    expect(writeLoadStackData(layout, { qty: 1, sku: 'B' }, paths, out)).toBe(1);
    expect(Array.from(positions)).toEqual(full);
    expect(keys[0]).toBe('B');
    expect(keys[1]).toBe('A');
    writeLoadStackData(layout, { qty: 24, sku: 'A' }, paths, out);
    expect(Array.from(positions)).toEqual(full);
    expect(out.positions).toBe(positions);
    expect(out.rotations).toBe(rotations);
    expect(out.keys).toBe(keys);
  });

  it.each<Partial<LoadStackLayout>>([{ rows: 0 }, { columns: 1.5 }, { maxCount: 501 },
    { gap: -1 }, { layerGap: Infinity }, { cartonSize: [0, 300, 250] }, { offset: [NaN, 0, 0] }])(
    'rejects invalid layout without writing: %j', invalid => {
      const out = buffers();
      out.positions.fill(123);
      expect(writeLoadStackData({ ...layout, ...invalid }, { qty: 24 }, paths, out)).toBe(0);
      expect(Array.from(out.positions)).toEqual(new Array(72).fill(123));
    },
  );

  it('rejects undersized buffers before writing', () => {
    const out = buffers(1);
    expect(() => writeLoadStackLayout(layout, 2, out)).toThrow(RangeError);
    expect(() => writeLoadStackData(layout, { qty: 2 }, paths, out)).toThrow(RangeError);
    expect(Array.from(out.positions)).toEqual([0, 0, 0]);
  });
});

describe('LoadStack summary from the drawing evaluator', () => {
  it('retains runs, aggregates articles in first-seen order and counts demand beyond capacity', () => {
    const data: MUDataJson = { items: [{ sku: 'A', qty: 3 }, { sku: 'B', qty: 2 }, { sku: 'A', qty: 4 },
      { qty: 1 }, { sku: 'C', qty: 10 }, { sku: 'B', qty: 7 }] };
    const capped = { ...layout, rows: 2, columns: 2, maxCount: 12 };
    const summary = summarizeLoadStackData(capped, data, paths);
    const out = buffers(12);
    expect(summary).toEqual({ drawn: writeLoadStackData(capped, data, paths, out), capacity: 12,
      requested: 27, noQuantity: false, layers: 3, totalLayers: 3,
      segments: [{ key: 'A', count: 3 }, { key: 'B', count: 2 }, { key: 'A', count: 4 },
        { key: undefined, count: 1 }, { key: 'C', count: 2 }],
      articles: [{ key: 'A', count: 7 }, { key: 'B', count: 2 }, { key: undefined, count: 1 }, { key: 'C', count: 2 }],
    });
    expect(out.keys).toEqual(summary.segments.flatMap(run => Array(run.count).fill(run.key)));
  });

  it.each([0, -1, 0.9, 4, 12, 17])('shares scalar quantity normalization and partial-layer math for %s', qty => {
    const stack = { ...layout, rows: 2, columns: 2, maxCount: 11 };
    const summary = summarizeLoadStackData(stack, { sku: 'A', qty }, paths);
    const drawn = writeLoadStackData(stack, { sku: 'A', qty }, paths, buffers());
    expect(summary.drawn).toBe(drawn);
    expect(summary.requested).toBe(Math.max(0, Math.floor(qty)));
    expect(summary.layers).toBe(Math.ceil(drawn / 4));
    expect(summary.totalLayers).toBe(3);
    expect(summary.noQuantity).toBe(false);
  });

  it('distinguishes an empty list from a missing/non-numeric quantity, including entries past the cap', () => {
    expect(summarizeLoadStackData(layout, { items: [], qty: 40 }, paths))
      .toMatchObject({ drawn: 0, requested: 0, noQuantity: false, articles: [] });
    for (const data of [{}, { qty: '4' }, { items: [{ qty: 30 }, {}] }] as MUDataJson[]) {
      expect(summarizeLoadStackData(layout, data, paths).noQuantity).toBe(true);
    }
    expect(summarizeLoadStackData(layout, { qty: 4 }, null))
      .toMatchObject({ drawn: 0, noQuantity: true, capacity: 24 });
    expect(summarizeLoadStackData({ ...layout, rows: 0 }, { qty: 4 }, paths))
      .toMatchObject({ drawn: 0, capacity: 0, layers: 0, totalLayers: 0 });
  });
});
