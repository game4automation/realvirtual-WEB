// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-783 — a multi-material mesh (one per glTF mesh: groups over ONE shared
 * vertex buffer) placed many times must bake to exactly the chunks the same
 * parts produce as separate single-material meshes (the pre-783 file
 * structure). Guards the staging cache: each (geometry, group) is compacted
 * once and reused by every item, and the result stays byte-identical.
 */
import { describe, it, expect } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, type BufferGeometry, type Material } from 'three';
import '../src/core/engine/rv-scene-loader';
import { groupSubGeometry } from '../src/core/editor/rv-editor-arena-classify';
import { bakeTree, chunkKeys, chunkByKey, group, makeTexture, bakedTriangles, sourceTriangles } from './fixtures/bake-fixture';

/** Box whose six faces alternate between material 0 and 1 (all faces share one vertex buffer). */
function twoGroupBox(): BufferGeometry {
  const g = new BoxGeometry(1, 1, 1);
  g.clearGroups();
  for (let f = 0; f < 6; f++) g.addGroup(f * 6, 6, f % 2);
  return g;
}

const POSITIONS: [number, number, number, number][] = [
  // x, y, z, x-scale (-1 = mirrored copy)
  [0, 0, 0, 1], [2, 0, 0, 1], [4, 1, 0, 1], [6, 0, 3, -1], [8, 2, 1, 1], [10, 0, 0, -1],
];

describe('bake — multi-material mesh with shared groups (plan-783)', () => {
  it('many copies of one multi-material geometry bake byte-identical to separate single-material meshes', async () => {
    const matA = new MeshStandardMaterial({ map: makeTexture() });
    const matB = new MeshStandardMaterial({ map: makeTexture(), color: 0x00ff00 });
    const mats: Material[] = [matA, matB];

    // A: one multi-material mesh per copy, all copies share ONE geometry.
    const shared = twoGroupBox();
    const rootA = group('Asset');
    POSITIONS.forEach(([x, y, z, s], i) => {
      const m = new Mesh(shared, mats);
      m.name = `part${i}`;
      m.position.set(x, y, z);
      m.scale.x = s;
      rootA.add(m);
    });

    // B: the same parts as separate single-material meshes (one per group, compact).
    const parts = shared.groups.map((_, gi) => groupSubGeometry(shared, gi));
    const rootB = group('Asset');
    POSITIONS.forEach(([x, y, z, s], i) => {
      const node = group(`part${i}`);
      node.position.set(x, y, z);
      node.scale.x = s;
      shared.groups.forEach((g, gi) => {
        const m = new Mesh(parts[gi], mats[g.materialIndex!]);
        m.name = `part${i}_${gi}`;
        node.add(m);
      });
      rootB.add(node);
    });

    const srcTris = sourceTriangles(rootA);
    const a = await bakeTree(rootA);
    const b = await bakeTree(rootB);
    expect(chunkKeys(a)).toEqual(chunkKeys(b));
    expect(chunkKeys(a)).toEqual([`tex:${matA.uuid}`, `tex:${matB.uuid}`].sort());
    expect(bakedTriangles(a)).toBe(srcTris);

    for (const key of chunkKeys(a)) {
      const ga = chunkByKey(a, key).geometry;
      const gb = chunkByKey(b, key).geometry;
      // Each group stages only its own 12 vertices (3 faces × 4), never the whole buffer.
      expect(ga.getAttribute('position').count).toBe(POSITIONS.length * 12);
      expect(Array.from(ga.index!.array)).toEqual(Array.from(gb.index!.array));
      for (const name of Object.keys(gb.attributes)) {
        expect(Array.from(ga.getAttribute(name).array), `${key} ${name}`).toEqual(Array.from(gb.getAttribute(name).array));
      }
    }
  });
});
