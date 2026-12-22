// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { AABB } from '../src/core/engine/rv-aabb';
import { DenseSpatialGridXZ, SpatialGridXZ } from '../src/core/engine/rv-spatial-grid';

interface Item { id: number; aabb: AABB }

function rng(seed: number): () => number {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
}

function box(x: number, z: number, width = 0.3, depth = width): AABB {
  const aabb = new AABB();
  aabb.min.set(x, -1, z); aabb.max.set(x + width, 1, z + depth);
  return aabb;
}

/** Former query logic: reset lengths, stamp deduplication, insertion-sort by
 *  seq and push into out. Rebuild buckets from the current insertion order so
 *  this oracle is independent of either production grid's storage/mutations. */
function legacyQuery(items: readonly Item[], query: AABB, cellSize: number, exact: boolean): Item[] {
  const inv = 1 / cellSize;
  const coord = (v: number): number => Math.max(-131071, Math.min(131071, Math.floor(v * inv)));
  type Entry = { item: Item; seq: number; lastQueryId: number };
  const cells = new Map<string, Entry[]>();
  for (let seq = 0; seq < items.length; seq++) {
    const item = items[seq], a = item.aabb;
    const entry: Entry = { item, seq, lastQueryId: -1 };
    for (let x = coord(a.min.x); x <= coord(a.max.x); x++) {
      for (let z = coord(a.min.z); z <= coord(a.max.z); z++) {
        const key = `${x},${z}`;
        let bucket = cells.get(key);
        if (!bucket) { bucket = []; cells.set(key, bucket); }
        bucket.push(entry);
      }
    }
  }
  const scratch: Entry[] = [], out: Item[] = [];
  scratch.length = 0; out.length = 0;
  for (let x = coord(query.min.x); x <= coord(query.max.x); x++) {
    for (let z = coord(query.min.z); z <= coord(query.max.z); z++) {
      const bucket = cells.get(`${x},${z}`);
      if (!bucket) continue;
      for (const entry of bucket) {
        if (entry.lastQueryId === 1) continue;
        entry.lastQueryId = 1;
        const a = entry.item.aabb;
        if (exact && (a.min.x > query.max.x || a.max.x < query.min.x
          || a.min.z > query.max.z || a.max.z < query.min.z)) continue;
        let j = scratch.length - 1;
        scratch.length++;
        while (j >= 0 && scratch[j].seq > entry.seq) { scratch[j + 1] = scratch[j]; j--; }
        scratch[j + 1] = entry;
      }
    }
  }
  for (const entry of scratch) out.push(entry.item);
  return out;
}

for (const Grid of [SpatialGridXZ, DenseSpatialGridXZ]) {
  describe(`${Grid.name} query buffer protocol`, () => {
    it('keeps cell-union false positives and exact boundary inclusion distinct', () => {
      const grid = new Grid<Item>(1);
      const item = { id: 0, aabb: box(0.1, 0.1, 0.1) };
      grid.insert(item);
      const out: Item[] = [item, item, item];
      expect(grid.queryCellUnion(box(0.8, 0.8, 0.1), out)).toBe(1);
      expect(out[0]).toBe(item);
      expect(grid.queryXZ(box(0.8, 0.8, 0.1), out)).toBe(0);
      expect(out.every(value => value === undefined)).toBe(true);
      expect(grid.queryXZ(box(0.2, 0.2, 0), out)).toBe(1);
      expect(out[0]).toBe(item);
      expect(out.length).toBe(3);
    });

    for (const cellSize of [0.5, 1, 4]) {
      it(`matches legacy exact/union candidates through mutations (${cellSize} m)`, () => {
        const random = rng(2297);
        const grid = new Grid<Item>(cellSize);
        const items: Item[] = Array.from({ length: 80 }, (_, id) => ({
          id, aabb: box((random() - 0.5) * 12, (random() - 0.5) * 12, 0.05 + random(), 0.05 + random()),
        }));
        // A point exactly on a cell boundary and a distant negative cell.
        items.push({ id: 80, aabb: box(-cellSize, 0, 0) });
        items.push({ id: 81, aabb: box(-10000, -10000, 0.1) });
        grid.rebuild(items);
        const stale: Item = { id: -1, aabb: box(0, 0) };
        const out: Item[] = Array(100).fill(stale);
        const capacity = out.length;
        for (let tick = 0; tick < 30; tick++) {
          grid.currentTick = tick;
          const index = Math.floor(random() * items.length);
          const item = items[index];
          if (tick % 3 === 0) {
            grid.remove(item); items.splice(index, 1);
            grid.insert(item); items.push(item); // reinsert gets the last seq
          } else {
            const next = box((random() - 0.5) * 12, (random() - 0.5) * 12, random(), random());
            item.aabb.min.copy(next.min); item.aabb.max.copy(next.max);
            if (tick % 7 === 0) {
              grid.remove(item);
              items.splice(index, 1); items.push(item); // lazy insert gets a new seq
            }
            grid.update(item);
          }
          if (tick === 15) { items.reverse(); grid.rebuild(items); }
          const queries = [
            box(-8, -8, 16), box(100, 100), box(-cellSize, 0, 0), box(-10000, -10000, 0.1),
            box((random() - 0.5) * 14, (random() - 0.5) * 14, random() * 3, random() * 3),
          ];
          for (const query of queries) {
            for (const exact of [true, false]) {
              out.fill(stale); // even an oversized, dirty caller buffer must be safe
              const expected = legacyQuery(items, query, cellSize, exact);
              const count = exact ? grid.queryXZ(query, out) : grid.queryCellUnion(query, out);
              expect(count).toBe(expected.length);
              expect(out.slice(0, count)).toEqual(expected); // order and duplicates too
              expect(out.length).toBe(capacity);
              expect(out.slice(count).every(value => value === undefined)).toBe(true);
            }
          }
        }
        grid.clear();
        for (const exact of [true, false]) {
          out.fill(stale);
          expect(exact ? grid.queryXZ(box(0, 0), out) : grid.queryCellUnion(box(0, 0), out)).toBe(0);
          expect(out.length).toBe(capacity);
          expect(out.every(value => value === undefined)).toBe(true);
        }
      });
    }

    it('retains output/scratch capacity after shrinking results and releases removed entries', () => {
      const grid = new Grid<Item>(1);
      const items = Array.from({ length: 20 }, (_, id) => ({ id, aabb: box(id * 0.2, 0) }));
      grid.rebuild(items);
      const out: Item[] = [];
      const wide = box(-1, -1, 7);
      expect(grid.queryCellUnion(wide, out)).toBe(items.length);
      const capacity = out.length;
      const internal = grid as unknown as { _queryScratch: unknown[]; _denseScratch?: unknown[] };
      const scratch = internal._denseScratch ?? internal._queryScratch;
      const scratchCapacity = scratch.length;
      expect(scratchCapacity).toBe(items.length);
      expect(scratch.every(value => value === undefined)).toBe(true);
      for (let i = 1; i < items.length; i++) grid.remove(items[i]);
      expect(grid.queryXZ(wide, out)).toBe(1);
      expect(out[0]).toBe(items[0]);
      expect(out.length).toBe(capacity);
      expect(out.slice(1).every(value => value === undefined)).toBe(true);
      expect(scratch.length).toBe(scratchCapacity);
      expect(scratch.every(value => value === undefined)).toBe(true);
      grid.remove(items[0]);
      expect(grid.queryCellUnion(wide, out)).toBe(0);
      expect(out.length).toBe(capacity);
      expect(out.every(value => value === undefined)).toBe(true);
    });
  });
}
