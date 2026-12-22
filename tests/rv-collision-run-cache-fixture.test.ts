// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Public primitive fixtures; only the bake builders create pick structures. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, CylinderGeometry, Euler, InterleavedBuffer, InterleavedBufferAttribute,
  Matrix4, Quaternion, SphereGeometry, Vector3, type BufferGeometry,
} from 'three';
import { buildPickStructure, buildSegmentOnlyStructure, type PickSegmentInput } from '../src/core/engine/rv-pick-build';
import { segmentBoxUnion } from '../src/core/engine/rv-pick-structure';
import {
  createNarrowCounters, createNarrowWitness, partsOverlap, partsOverlapBruteForce,
  getRunCacheStats, resetRunCacheStats, setRunCacheEnabled, setRunCacheLimit,
  type NarrowPart, type NarrowWitness,
} from '../src/core/engine/rv-collision-narrowphase';
import { TOUCH_EPS } from '../src/core/engine/rv-collision-tri-tri';
import { makeRandom } from './helpers/seeded-random';

interface Geo {
  position: Float32Array;
  index: Uint32Array;
  segments: PickSegmentInput[];
}
type Mode = 'tree' | 'segonly' | 'brute';

/** Each primitive is a separate contiguous segment, as in the baked index. */
function assembly(shapes: Array<{ geo: BufferGeometry; at: Matrix4 }>): Geo {
  let vc = 0, ic = 0;
  for (const s of shapes) {
    vc += s.geo.getAttribute('position').count;
    ic += s.geo.index!.count;
  }
  const position = new Float32Array(vc * 3), index = new Uint32Array(ic);
  const segments: PickSegmentInput[] = [];
  const v = new Vector3();
  let vo = 0, io = 0;
  for (const s of shapes) {
    const pos = s.geo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(s.at);
      position.set([v.x, v.y, v.z], (vo + i) * 3);
    }
    const idx = s.geo.index!.array;
    for (let i = 0; i < idx.length; i++) index[io + i] = idx[i] + vo;
    segments.push({ indexStart: io, indexCount: idx.length, node: segments.length, owner: segments.length });
    vo += pos.count; io += idx.length;
  }
  return { position, index, segments };
}

function smallAssembly(size = 1): Geo {
  return assembly([
    { geo: new BoxGeometry(0.6 * size, 0.5, 0.5, 2, 2, 2), at: new Matrix4() },
    { geo: new SphereGeometry(0.28, 8, 6), at: new Matrix4().makeTranslation(0.5, 0.05, 0) },
    { geo: new CylinderGeometry(0.15, 0.2, 0.6, 8, 1),
      at: new Matrix4().makeRotationX(0.4).setPosition(0, 0.1, 0.5 * size) },
  ]);
}

function makePart(geo: Geo, mode: Mode, segments?: number[]): NarrowPart {
  // The builder permutes only this copy, leaving each fixture and other parts intact.
  const index = geo.index.slice();
  const pick = mode === 'brute' ? null : mode === 'tree'
    ? buildPickStructure(geo.position, index, geo.segments, { clusterTris: 16, leafClusters: 2 }).data
    : buildSegmentOnlyStructure(geo.position, index, geo.segments);
  const iv = segments ?? [0, geo.segments.length - 1];
  const intervals: number[] = [];
  const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  const grow = (x: number, y: number, z: number): void => {
    if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (z < box[2]) box[2] = z;
    if (x > box[3]) box[3] = x; if (y > box[4]) box[4] = y; if (z > box[5]) box[5] = z;
  };
  const segmentBox = new Float64Array(6);
  for (let k = 0; k < iv.length; k += 2) {
    if (pick !== null) {
      intervals.push(iv[k], iv[k + 1]);
      if (segmentBoxUnion(pick, iv[k], iv[k + 1], segmentBox)) {
        grow(segmentBox[0], segmentBox[1], segmentBox[2]);
        grow(segmentBox[3], segmentBox[4], segmentBox[5]);
      }
    } else {
      const start = geo.segments[iv[k]].indexStart;
      const last = geo.segments[iv[k + 1]];
      const end = last.indexStart + last.indexCount;
      intervals.push(start / 3, end / 3 - 1);
      for (let i = start; i < end; i++) {
        const q = index[i] * 3;
        grow(geo.position[q], geo.position[q + 1], geo.position[q + 2]);
      }
    }
  }
  return {
    pick, segmentOnly: mode === 'segonly', position: geo.position, positionReader: null, index,
    intervals: Uint32Array.from(intervals), intervalCount: intervals.length / 2,
    localBox: box, world: Float64Array.from(new Matrix4().elements),
  };
}

function pose(rnd: () => number, spread: number, mirror = false): Matrix4 {
  const rotation = new Quaternion().setFromEuler(new Euler(rnd() * 6, rnd() * 6, rnd() * 6));
  const scale = new Vector3((mirror ? -1 : 1) * (0.8 + rnd() * 0.4), 0.8 + rnd() * 0.4, 0.8 + rnd() * 0.4);
  const at = new Vector3((rnd() - 0.5) * spread, (rnd() - 0.5) * spread, (rnd() - 0.5) * spread);
  return new Matrix4().compose(at, rotation, scale);
}

/** Counters are compared per call, before the oracle replaces the module scratch. */
function compare(
  a: NarrowPart, b: NarrowPart, label: string,
  onWitness: NarrowWitness | null = null, offWitness: NarrowWitness | null = null,
  toleranceReference?: number,
) {
  const on = createNarrowCounters(), off = createNarrowCounters();
  setRunCacheEnabled(true);
  const hit = partsOverlap(a, b, 0, TOUCH_EPS, on, onWitness, toleranceReference);
  setRunCacheEnabled(false);
  expect(partsOverlap(a, b, 0, TOUCH_EPS, off, offWitness, toleranceReference), label).toBe(hit);
  expect(on.runPairs, `${label}: runPairs`).toBe(off.runPairs);
  expect(on.trianglesTested, `${label}: trianglesTested`).toBe(off.trianglesTested);
  expect(on.boxesTested, `${label}: boxesTested`).toBe(off.boxesTested);
  expect(on, `${label}: all counters`).toEqual(off);
  expect(partsOverlapBruteForce(a, b, TOUCH_EPS, toleranceReference), `${label}: oracle`).toBe(hit);
  if (onWitness !== null) expect(onWitness, `${label}: witness`).toEqual(offWitness);
  return { hit, counters: on };
}

function bothOrders(a: NarrowPart, b: NarrowPart, label: string): void {
  compare(a, b, label);
  compare(b, a, `${label}: swapped`);
}

afterEach(() => {
  setRunCacheEnabled(true);
  setRunCacheLimit(null);
});

describe('per-call run cache on public fixtures', () => {
  it('grows both initially 256-triangle pools for larger runs', () => {
    // Run first, before the other fixtures warm up the module's pools.
    const box = (size: number) => assembly([
      { geo: new BoxGeometry(size, size, size, 6, 6, 6), at: new Matrix4() },
    ]);
    const a = makePart(box(2), 'brute'), b = makePart(box(1), 'brute');
    expect(a.index!.length / 3).toBeGreaterThan(256);
    expect(b.index!.length / 3).toBeGreaterThan(256);
    resetRunCacheStats();
    expect(compare(a, b, 'nested subdivided boxes').hit).toBe(false);
    const stats = getRunCacheStats();
    expect(stats.aLoads).toBeGreaterThan(0);
    expect(stats.bLoads).toBeGreaterThan(0);
    expect(stats.poolGrowths).toBeGreaterThan(0);
  });

  it('reuses both sides on a multi-cluster pair', () => {
    const geo = assembly(Array.from({ length: 2 }, () => ({
      geo: new SphereGeometry(1, 8, 6), at: new Matrix4(),
    })));
    const a = makePart(geo, 'tree'), b = makePart(geo, 'tree');
    expect(a.pick!.clusterCount).toBeGreaterThan(1);
    resetRunCacheStats();
    expect(compare(a, b, 'coincident sphere surfaces').hit).toBe(false);
    const stats = getRunCacheStats();
    expect(stats.bHits).toBeGreaterThan(0);
    expect(stats.aHits).toBeGreaterThan(0);

    // Empty calls from a reader must not invalidate the enclosing call's cache.
    const empty = { ...a, intervalCount: 0 }, nested = createNarrowCounters();
    let reads = 0;
    b.position = null;
    b.positionReader = {
      count: geo.position.length / 3,
      getX(i) {
        reads++;
        expect(partsOverlap(empty, b, 0, TOUCH_EPS, nested)).toBe(false);
        expect(partsOverlap(a, empty, 0, TOUCH_EPS, nested)).toBe(false);
        return geo.position[i * 3];
      },
      getY: (i) => geo.position[i * 3 + 1],
      getZ: (i) => geo.position[i * 3 + 2],
    };
    resetRunCacheStats();
    expect(compare(a, b, 'nested empty reader calls').hit).toBe(false);
    expect(reads).toBeGreaterThan(0);
    expect(nested).toEqual(createNarrowCounters());
    expect(getRunCacheStats()).toEqual(stats);
  });

  it('reloads identical runs across consecutive pose and in-place geometry changes', () => {
    for (const change of ['pose', 'geometry'] as const) {
      const box = (size: number) => assembly([
        { geo: new BoxGeometry(size, size, size), at: new Matrix4() },
      ]);
      const a = makePart(box(2), 'brute'), b = makePart(box(1), 'brute');
      const original = b.position!.slice();
      const states = change === 'pose' ? [0, 0.75, 0] : [0.2, 1, 0.2];
      const apply = (state: number): void => {
        b.world[12] = change === 'pose' ? state : 0.75;
        if (change === 'geometry') {
          for (let i = 0; i < original.length; i++) b.position![i] = original[i] * state;
        }
      };
      // The original boxes remain conservative and overlap in every state.
      // Containment is free; the middle state crosses A's surface.
      setRunCacheEnabled(true);
      const cached = states.map((state) => {
        apply(state);
        const counters = createNarrowCounters();
        const hit = partsOverlap(a, b, 0, TOUCH_EPS, counters);
        expect(counters.runPairs, `${change}: triangles reached`).toBeGreaterThan(0);
        return hit;
      });
      expect(cached, change).toEqual([false, true, false]);
      // Replay only after all cached calls, so an uncached reset cannot mask staleness.
      setRunCacheEnabled(false);
      states.forEach((state, i) => {
        apply(state);
        expect(partsOverlap(a, b, 0, TOUCH_EPS, createNarrowCounters()), `${change}: replay ${i}`).toBe(cached[i]);
        expect(partsOverlapBruteForce(a, b, TOUCH_EPS), `${change}: oracle ${i}`).toBe(cached[i]);
      });
    }
  });

  it('keeps B hits when oversized A runs use scratch', () => {
    const geo = assembly(Array.from({ length: 2 }, () => ({
      geo: new SphereGeometry(1, 48, 48), at: new Matrix4(),
    })));
    const a = makePart(geo, 'segonly');
    const b = makePart(assembly([{ geo: new BoxGeometry(0.5, 0.5, 0.5), at: new Matrix4() }]), 'brute');
    expect(geo.segments[0].indexCount / 3).toBeGreaterThan(4096);
    resetRunCacheStats();
    expect(compare(a, b, 'oversized enclosing sphere runs').hit).toBe(false);
    const stats = getRunCacheStats();
    expect(stats.aScratchFallbacks).toBeGreaterThan(0);
    expect(stats.aLoads).toBe(0);
    expect(stats.bHits).toBeGreaterThan(0);
  });

  it('matches the uncached walks and oracle for all part pairs in 300 seeded poses', () => {
    const fixtures = [smallAssembly(), smallAssembly(1.2)].map((geo) => [
      makePart(geo, 'tree'), makePart(geo, 'segonly'), makePart(geo, 'brute'),
      makePart(geo, 'tree', [0, 0, 2, 2]), makePart(geo, 'segonly', [0, 0, 2, 2]),
    ]);
    for (const parts of fixtures) {
      expect(parts[0].pick!.segmentCount).toBe(3);
      expect(parts[0].pick!.clusterCount).toBeGreaterThan(3);
      expect(parts[0].pick!.treeNodeCount).toBeGreaterThan(1);
    }
    const rnd = makeRandom(24201);
    const hits = [0, 0, 0, 0], misses = [0, 0, 0, 0];
    for (let i = 0; i < 300; i++) {
      const spread = i % 3 === 0 ? 4 : 1.3;
      const wa = pose(rnd, spread, i % 7 === 0), wb = pose(rnd, spread, i % 11 === 0);
      for (const part of fixtures[0]) part.world.set(wa.elements);
      for (const part of fixtures[1]) part.world.set(wb.elements);
      for (let ai = 0; ai < fixtures[0].length; ai++) for (let bi = 0; bi < fixtures[1].length; bi++) {
        const a = fixtures[0][ai], b = fixtures[1][bi];
        for (const [first, second] of [[a, b], [b, a]]) {
          const walk = (first.pick !== null && !first.segmentOnly ? 2 : 0)
            + (second.pick !== null && !second.segmentOnly ? 1 : 0);
          const { hit } = compare(first, second, `pose ${i}, parts ${ai}/${bi}, walk ${walk}`);
          (hit ? hits : misses)[walk]++;
        }
      }
    }
    for (let walk = 0; walk < 4; walk++) {
      expect(hits[walk], `walk ${walk}: hits`).toBeGreaterThan(0);
      expect(misses[walk], `walk ${walk}: misses`).toBeGreaterThan(0);
    }
  }, 90_000); // ~4 s on coder, over the 15 s default on the 6-thread test machine

  it('tests and refreshes the same witness first on an identical second call', () => {
    const geo = smallAssembly();
    const a = makePart(geo, 'tree'), b = makePart(geo, 'tree');
    b.world.set(new Matrix4().makeTranslation(0.2, 0.07, 0.04).elements);
    const on = createNarrowWitness(), off = createNarrowWitness();
    expect(compare(a, b, 'first witness call', on, off).hit).toBe(true);
    expect(on.valid).toBe(true);
    const saved = { ...on };
    const second = compare(a, b, 'second witness call', on, off);
    expect(second.hit).toBe(true);
    expect(second.counters.runPairs).toBe(1);
    expect(on).toEqual(saved);
    expect(off).toEqual(saved);
    // A later call uses fresh geometry and transforms, even with the same run positions.
    b.world[12] = 4;
    expect(compare(a, b, 'moved witness pair', on, off).hit).toBe(false);
  });

  it('preserves the original tolerance metric under a swapped reflected scale', () => {
    const geo = assembly([{ geo: new BoxGeometry(1, 1, 1, 2, 2, 2), at: new Matrix4() }]);
    const a = makePart(geo, 'tree'), b = makePart(geo, 'segonly');
    a.world.set(new Matrix4().makeScale(2, 2, 2).elements);
    for (const depth of [TOUCH_EPS * 0.5, TOUCH_EPS * 2]) {
      b.world.set(new Matrix4().makeScale(-0.5, 0.5, 0.5).setPosition(1.25 - depth, 0.13, 0.17).elements);
      const original = compare(a, b, `tolerance depth ${depth}`).hit;
      expect(compare(b, a, `swapped tolerance depth ${depth}`, null, null, 2).hit).toBe(original);
      expect(original).toBe(depth > TOUCH_EPS);
    }
  });

  it('drops NaN and degenerate triangles without throwing in either operand order', () => {
    const clean = smallAssembly();
    const target = makePart(clean, 'segonly');
    target.world.set(new Matrix4().makeTranslation(0.2, 0.07, 0.04).elements);
    for (const invalid of ['nan', 'degenerate'] as const) for (const mode of ['tree', 'segonly', 'brute'] as const) {
      // Build finite bounds first so the invalid triangles reach the run loader.
      const damaged = { ...clean, position: clean.position.slice() };
      const part = makePart(damaged, mode);
      if (invalid === 'nan') damaged.position[part.index![0] * 3] = NaN;
      else {
        part.index![1] = part.index![0];
        part.index![2] = part.index![0];
      }
      bothOrders(part, target, `${invalid}, ${mode}`);
    }
    // Entirely invalid runs also exercise kept === 0 rather than just skipping one triangle.
    for (const value of [NaN, 0]) {
      const part = makePart(clean, 'brute');
      part.position = new Float32Array(clean.position.length).fill(value);
      expect(compare(part, target, `all vertices ${value}`).hit).toBe(false);
      expect(compare(target, part, `all vertices ${value}, swapped`).hit).toBe(false);
    }
  });

  it('loads positionReader and non-indexed vertices through either side of the cache', () => {
    const geo = smallAssembly();
    const regular = makePart(geo, 'tree');
    const reader = makePart(geo, 'segonly');
    const data = new Float32Array(geo.position.length / 3 * 4);
    for (let i = 0; i < geo.position.length / 3; i++) {
      data.set([geo.position[i * 3], geo.position[i * 3 + 1], geo.position[i * 3 + 2], 7], i * 4);
    }
    reader.position = null;
    reader.positionReader = new InterleavedBufferAttribute(new InterleavedBuffer(data, 4), 3, 0);
    reader.world.set(new Matrix4().makeTranslation(0.2, 0.07, 0.04).elements);
    bothOrders(regular, reader, 'interleaved positionReader');
    const nonIndexed = makePart(geo, 'brute', [0, 0, 2, 2]);
    const positions = new Float32Array(nonIndexed.index!.length * 3);
    for (let i = 0; i < nonIndexed.index!.length; i++) {
      const q = nonIndexed.index![i] * 3;
      positions.set([geo.position[q], geo.position[q + 1], geo.position[q + 2]], i * 3);
    }
    nonIndexed.position = positions;
    nonIndexed.index = null;
    nonIndexed.world.set(reader.world);
    bothOrders(regular, nonIndexed, 'non-indexed disjoint intervals');
    bothOrders(reader, nonIndexed, 'reader against non-indexed');
  });

  it('falls back when runs exceed the forced pool bound and preserves every counter', () => {
    const geo = smallAssembly();
    const parts = [makePart(geo, 'tree'), makePart(geo, 'segonly'), makePart(geo, 'brute')];
    const rnd = makeRandom(24202);
    setRunCacheLimit(20); // One full cluster fits, but two full clusters cannot coexist.
    resetRunCacheStats();
    let runPairs = 0, hits = 0, misses = 0;
    for (let i = 0; i < 30; i++) {
      const world = pose(rnd, i % 3 === 0 ? 4 : 1.2);
      for (const a of parts) for (const bMode of ['tree', 'segonly', 'brute'] as const) {
        const b = makePart(geo, bMode);
        b.world.set(world.elements);
        for (const [first, second] of [[a, b], [b, a]]) {
          const result = compare(first, second, `overflow pose ${i}, ${bMode}`);
          runPairs += result.counters.runPairs;
          if (result.hit) hits++; else misses++;
        }
      }
    }
    expect(runPairs).toBeGreaterThan(1);
    expect(hits).toBeGreaterThan(0);
    expect(misses).toBeGreaterThan(0);
    expect(getRunCacheStats().limitFallbacks).toBeGreaterThan(0);
    setRunCacheLimit(0);
    bothOrders(parts[0], parts[1], 'no run fits');
  });
});
