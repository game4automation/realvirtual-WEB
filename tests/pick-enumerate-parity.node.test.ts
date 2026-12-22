// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Matrix4, Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { buildPickStructure, buildSegmentOnlyStructure } from '../src/core/engine/rv-pick-build';
import {
  createPickCounters, raycastEnumerate, raycastPickNearest, raycastSurfaceNearest,
  type PickHit, type PickQueryOptions,
} from '../src/core/engine/rv-pick-structure';

// One chunk. Two covers, two segments of owner 0 (farther one first),
// a second owner with two faces in one segment and a reversed face.
function layers(path: string, blocks = true) {
  const depths = [1, 2, 8, 3, 7, 4, 5, 6];
  const position = new Float32Array(depths.flatMap(z => [-1, -1, -z, 1, -1, -z, 0, 1, -z]));
  const index = Uint32Array.from({ length: depths.length * 3 }, (_, i) => i);
  index.set([21, 23, 22], 21);
  const owners = [-1, -1, 0, 0, 4, 5, 6];
  const segments = owners.map((owner, s) => ({
    owner, node: 10 + s, indexStart: (s > 4 ? s + 1 : s) * 3, indexCount: s === 4 ? 6 : 3,
  }));
  const data = path === 'segment-only'
    ? buildSegmentOnlyStructure(position, index, segments, { blocks })
    : buildPickStructure(position, index, segments, { blocks, leafClusters: 2 }).data;
  if (path === 'tree') expect(data.treeNodeCount).toBeGreaterThan(1);
  const args = [data, position, index, 0, 0, 0, 0, 0, -1] as const;
  const query = { linear: path === 'linear' };
  const enumerate = (options?: PickQueryOptions) => raycastEnumerate(...args, { ...query, ...options });
  return { args, query, enumerate };
}

function hit(segment: number, triangle: number, distance: number, owner: number, blocked = false): PickHit {
  return { segment, triangle, distance, owner, node: 10 + segment, blocked };
}

describe.each(['tree', 'linear', 'segment-only'])('enumerate (%s)', path => {
  it('finds every owner behind both blockers and keeps only its nearest face', () => {
    const { args, enumerate } = layers(path);
    const originalIndex = args[2].slice();
    const counters = createPickCounters();
    const hits = enumerate({ counters });
    expect([...hits].sort((a, b) => a.distance - b.distance)).toStrictEqual([
      hit(0, 0, 1, -1, true), hit(1, 1, 2, -1, true),
      hit(3, 3, 3, 0), hit(4, 5, 4, 4), hit(5, 6, 5, 5),
    ]);
    expect(counters.rays).toBe(1);
    expect(counters.trianglesTested).toBe(8);
    expect(args[2]).toStrictEqual(originalIndex);
    const reused = hits.find(h => h.owner === 0);
    expect(enumerate({ near: 9 })).toHaveLength(0);
    const next = enumerate({ near: 8 });
    expect(next).toBe(hits);
    expect(next).toStrictEqual([hit(2, 2, 8, 0)]);
    expect(next[0]).toBe(reused);
  });

  it('skips hidden segments and clips each hit independently, including transparent geometry', () => {
    const { enumerate } = layers(path, false);
    expect(enumerate({ near: 1, far: 2 })).toStrictEqual([hit(0, 0, 1, -1)]);
    const hits = enumerate({ hiddenSegments: new Set([0, 3]), skipSegment: s => s === 1 || s === 5 });
    expect([...hits].sort((a, b) => a.distance - b.distance)).toStrictEqual([
      hit(4, 5, 4, 4), hit(2, 2, 8, 0),
    ]);
  });

  it('preserves exact pick and surface results and pruning before and after enumeration', () => {
    const { args, query, enumerate } = layers(path);
    const cases: PickQueryOptions[] = [query, { ...query, near: 3 }, { ...query, far: 1 }];
    for (const options of cases) {
      const expected = options.far === 1 ? null : options.near === 3 ? hit(3, 3, 3, 0) : hit(0, 0, 1, -1, true);
      const counters = createPickCounters();
      const nearest = () => {
        expect(raycastPickNearest(...args, { ...options, counters })).toStrictEqual(expected);
        expect(raycastSurfaceNearest(...args, options)).toStrictEqual(expected && { ...expected, blocked: false });
      };
      nearest();
      const before = { ...counters };
      expect(before.trianglesTested).toBeLessThan(8);
      enumerate(options);
      nearest();
      expect(counters.boxesTested).toBe(2 * before.boxesTested);
      expect(counters.trianglesTested).toBe(2 * before.trianglesTested);
    }
  });

  it('uses the mirrored placement winding and returns chunk-local distances', () => {
    const { args: [data, position, index], query } = layers(path);
    const world = new Matrix4().makeScale(-2, 1, 3).setPosition(4, 2, 1);
    const inverse = world.clone().invert();
    const ray = new Ray(new Vector3(4, 2, 1), new Vector3(0, 0, -1)).applyMatrix4(inverse);
    const o = ray.origin, d = ray.direction;
    const args = [data, position, index, o.x, o.y, o.z, d.x, d.y, d.z,
      { ...query, flipWinding: inverse.determinant() < 0 }] as const;
    expect(raycastEnumerate(...args)).toStrictEqual([hit(6, 7, 6, 6)]);
    expect(raycastPickNearest(...args)).toStrictEqual(hit(6, 7, 6, 6));
    expect(raycastSurfaceNearest(...args)).toStrictEqual(hit(6, 7, 6, 6));
  });
});
