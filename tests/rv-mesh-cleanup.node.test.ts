// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The duplicate-triangle kernel behind `editor.cleanupMeshes`
 * (`src/core/editor/rv-mesh-cleanup.ts`): what counts as a duplicate, which copy
 * stays across materials, the never-empty-group rule, attribute preservation,
 * vertex compaction and the no-change answer.
 */
import { describe, it, expect } from 'vitest';
import { BufferAttribute, BufferGeometry, InterleavedBuffer, InterleavedBufferAttribute } from 'three';
import { cleanupDuplicateTriangles, MESH_CLEANUP_GROUP_LAYOUT } from '../src/core/editor/rv-mesh-cleanup';

type V3 = [number, number, number];
const A: V3 = [0, 0, 0], B: V3 = [1, 0, 0], C: V3 = [0, 1, 0], D: V3 = [1, 1, 0], E: V3 = [2, 0, 0], F: V3 = [2, 1, 0];

/** Indexed geometry with one vertex per corner (so attributes per corner are distinct). */
function soup(tris: V3[][], groups?: Array<[number, number]>): BufferGeometry {
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [], col: number[] = [];
  let k = 0;
  for (const t of tris) for (const p of t) {
    pos.push(...p); nrm.push(0, 0, 1); uv.push(k * 0.01, k * 0.02); col.push(k / 100, 0.5, 1 - k / 100, 1); k++;
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  g.setAttribute('color', new BufferAttribute(new Uint8Array(col.map((c) => Math.round(c * 255))), 4, true));
  g.setIndex(Array.from({ length: k }, (_, i) => i));
  if (groups) {
    let start = 0;
    for (const [count, mat] of groups) { g.addGroup(start * 3, count * 3, mat); start += count; }
  }
  return g;
}

/** The corner positions of the output triangles, as strings, in order. */
function triangles(g: BufferGeometry): string[] {
  const p = g.getAttribute('position'), idx = g.index!;
  const out: string[] = [];
  for (let t = 0; t < idx.count / 3; t++) {
    const c = [0, 1, 2].map((k) => { const i = idx.getX(t * 3 + k); return `${p.getX(i)},${p.getY(i)},${p.getZ(i)}`; });
    out.push(c.join('|'));
  }
  return out;
}

function changed(g: BufferGeometry, opts?: { useGroups?: boolean }) {
  const r = cleanupDuplicateTriangles(g, opts);
  if (!r.changed) throw new Error(`expected a change, got ${JSON.stringify(r)}`);
  return r;
}

describe('rv-mesh-cleanup — what is a duplicate', () => {
  it('removes a same-winding duplicate, keeps the first occurrence', () => {
    const r = changed(soup([[A, B, C], [B, D, C], [A, B, C]]));
    expect(r.stats.trianglesBefore).toBe(3);
    expect(r.stats.trianglesAfter).toBe(2);
    expect(r.stats.removedSameMaterial).toBe(1);
    expect(r.stats.removedCrossMaterial).toBe(0);
    expect(triangles(r.geometry)).toEqual(['0,0,0|1,0,0|0,1,0', '1,0,0|1,1,0|0,1,0']);
  });

  it('a cyclic rotation of the corners is the same triangle', () => {
    const r = changed(soup([[A, B, C], [B, C, A], [C, A, B]]));
    expect(r.stats.trianglesAfter).toBe(1);
    expect(r.stats.removedSameMaterial).toBe(2);
  });

  it('a reverse-wound copy is NOT a duplicate (double-sided sheets stay)', () => {
    expect(cleanupDuplicateTriangles(soup([[A, B, C], [A, C, B]])).changed).toBe(false);
    // …while two reverse-wound copies of each other ARE duplicates (A,C,B ≡ B,A,C)
    const r = changed(soup([[A, B, C], [A, C, B], [B, A, C]]));
    expect(r.stats.trianglesAfter).toBe(2);
  });

  it('compares the Float32 bits, not an epsilon', () => {
    const near: V3 = [0, Math.fround(1 + 2 ** -20), 0];
    expect(cleanupDuplicateTriangles(soup([[A, B, C], [A, B, near]])).changed).toBe(false);
  });

  it('degenerate triangles are left alone', () => {
    expect(cleanupDuplicateTriangles(soup([[A, A, B], [A, A, B]])).changed).toBe(false);
  });

  it('several copies: one stays', () => {
    const r = changed(soup([[A, B, C], [A, B, C], [A, B, C], [A, B, C], [B, D, C]]));
    expect(r.stats.trianglesAfter).toBe(2);
    expect(r.stats.removedSameMaterial).toBe(3);
    expect(r.stats.perMaterial).toEqual({ 0: 3 });
  });

  it('no duplicates → changed:false and no geometry', () => {
    const r = cleanupDuplicateTriangles(soup([[A, B, C], [B, D, C]]));
    expect(r.changed).toBe(false);
    expect('geometry' in r).toBe(false);
    expect(r.stats.trianglesAfter).toBe(2);
  });
});

describe('rv-mesh-cleanup — materials', () => {
  it('across materials the copy in the material with fewer triangles stays', () => {
    // group 0 (mat 0): body with 3 tris incl. the hole wall; group 1 (mat 1): 1 highlight tri = the wall
    const g = soup([[A, B, C], [B, D, C], [B, E, D], [A, B, C]], [[3, 0], [1, 1]]);
    const r = changed(g);
    expect(r.stats.removedCrossMaterial).toBe(1);
    expect(r.stats.removedSameMaterial).toBe(0);
    expect(r.stats.perMaterial).toEqual({ 0: 1 });
    expect(r.geometry.groups).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 3, materialIndex: 1 },
    ]);
    // the highlight keeps A,B,C; the body lost its copy, its other triangles keep their order
    expect(triangles(r.geometry)).toEqual(['1,0,0|1,1,0|0,1,0', '1,0,0|2,0,0|1,1,0', '0,0,0|1,0,0|0,1,0']);
  });

  it('tie → the lower materialIndex keeps the copy', () => {
    // mat 0 and mat 1 both hold 2 triangles; A,B,C is in both
    const g = soup([[A, B, C], [B, E, D], [A, B, C], [E, F, D]], [[2, 0], [2, 1]]);
    const r = changed(g);
    expect(r.stats.removedCrossMaterial).toBe(1);
    expect(r.stats.perMaterial).toEqual({ 1: 1 });
    expect(r.geometry.groups.map((x) => x.count)).toEqual([6, 3]);
    expect(triangles(r.geometry)[0]).toBe('0,0,0|1,0,0|0,1,0');
  });

  it('several copies in the winning material: one stays, the others count as same-material', () => {
    // mat 0: 4 tris, mat 1: 2 tris (both = A,B,C)
    const g = soup([[A, B, C], [B, D, C], [B, E, D], [E, F, D], [A, B, C], [A, B, C]], [[4, 0], [2, 1]]);
    const r = changed(g);
    expect(r.stats.removedCrossMaterial).toBe(1);
    expect(r.stats.removedSameMaterial).toBe(1);
    expect(r.stats.trianglesAfter).toBe(4);
    expect(r.geometry.groups.map((x) => x.count / 3)).toEqual([3, 1]);
  });

  it('never empties a group: a group whose every triangle would go keeps them all', () => {
    // mat 2 (1 tri) beats mat 1 (2 tris, both duplicates of mat 2's / mat 0's ... ) for A,B,C
    // group 1 = [A,B,C] only; group 2 = [A,B,C] only; group 0 = body
    const g = soup([[A, B, C], [B, D, C], [B, E, D], [A, B, C], [A, B, C]], [[3, 0], [1, 1], [1, 2]]);
    const r = changed(g);
    // group 0 loses its copy (cross); group 1 and group 2 tie (1 tri each) → mat 1 wins,
    // group 2 would be emptied → it keeps its triangle.
    expect(r.stats.keptToAvoidEmptyGroup).toEqual([2]);
    expect(r.stats.removedCrossMaterial).toBe(1);
    expect(r.geometry.groups.map((x) => x.count / 3)).toEqual([2, 1, 1]);
  });

  it('nothing but an emptied group to remove → changed:false, reported', () => {
    const g = soup([[A, B, C], [A, B, C]], [[1, 0], [1, 1]]);
    const r = cleanupDuplicateTriangles(g);
    expect(r.changed).toBe(false);
    expect(r.stats.keptToAvoidEmptyGroup).toEqual([1]);
  });

  it('useGroups:false treats every triangle as one material and writes no groups', () => {
    const g = soup([[A, B, C], [B, D, C], [A, B, C]], [[2, 0], [1, 1]]);
    const r = changed(g, { useGroups: false });
    expect(r.stats.removedSameMaterial).toBe(1);
    expect(r.geometry.groups).toEqual([]);
  });

  it('groups that do not partition the triangles are refused', () => {
    const g = soup([[A, B, C], [A, B, C]]);
    g.addGroup(0, 3, 0); // the second triangle is in no group
    const r = cleanupDuplicateTriangles(g);
    expect(r.changed).toBe(false);
    expect(r.changed === false && r.reason).toBe(MESH_CLEANUP_GROUP_LAYOUT);
  });

  it('keeps the group order and materialIndex values when groups are not sorted by start', () => {
    const g = soup([[A, B, C], [B, D, C], [A, B, C]]);
    g.addGroup(6, 3, 0); // [A,B,C] copy, 1 tri, mat 0
    g.addGroup(0, 6, 1); // body, 2 tris, mat 1
    const r = changed(g);
    expect(r.stats.removedCrossMaterial).toBe(1);
    expect(r.geometry.groups).toEqual([
      { start: 0, count: 3, materialIndex: 0 },
      { start: 3, count: 3, materialIndex: 1 },
    ]);
    expect(triangles(r.geometry)).toEqual(['0,0,0|1,0,0|0,1,0', '1,0,0|1,1,0|0,1,0']);
  });
});

describe('rv-mesh-cleanup — output geometry', () => {
  it('copies every attribute (type, itemSize, normalized) and the per-corner values of the kept triangles', () => {
    const g = soup([[A, B, C], [A, B, C], [B, D, C]]);
    const r = changed(g);
    const out = r.geometry;
    expect(Object.keys(out.attributes).sort()).toEqual(['color', 'normal', 'position', 'uv']);
    const col = out.getAttribute('color') as BufferAttribute;
    expect(col.array).toBeInstanceOf(Uint8Array);
    expect(col.normalized).toBe(true);
    expect(col.itemSize).toBe(4);
    // kept: source corners 0,1,2 and 6,7,8 → output vertices 0..5
    const src = [0, 1, 2, 6, 7, 8];
    for (let v = 0; v < 6; v++) {
      for (const name of ['position', 'normal', 'uv', 'color']) {
        const a = g.getAttribute(name), b = out.getAttribute(name);
        for (let k = 0; k < a.itemSize; k++) expect(b.getComponent(v, k), `${name}[${v}].${k}`).toBe(a.getComponent(src[v], k));
      }
    }
  });

  it('drops the vertices no kept triangle uses and writes a Uint16 index below 65536 vertices', () => {
    const r = changed(soup([[A, B, C], [A, B, C], [B, D, C]]));
    expect(r.stats.verticesBefore).toBe(9);
    expect(r.stats.verticesAfter).toBe(6);
    expect(r.geometry.getAttribute('position').count).toBe(6);
    expect(r.geometry.index!.array).toBeInstanceOf(Uint16Array);
  });

  it('handles non-indexed input (index = 0..n-1)', () => {
    const g = soup([[A, B, C], [B, D, C], [C, A, B]]);
    g.setIndex(null);
    const r = changed(g);
    expect(r.stats.trianglesAfter).toBe(2);
    expect(r.geometry.index).not.toBeNull();
    expect(triangles(r.geometry)).toEqual(['0,0,0|1,0,0|0,1,0', '1,0,0|1,1,0|0,1,0']);
  });

  it('shared corners (a welded mesh) dedupe by vertex id too', () => {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([...A, ...B, ...C, ...D]), 3));
    g.setIndex([0, 1, 2, 1, 3, 2, 2, 0, 1]);
    const r = changed(g);
    expect(r.stats.trianglesAfter).toBe(2);
    expect(r.stats.verticesAfter).toBe(4);
  });

  it('never modifies the input', () => {
    const g = soup([[A, B, C], [A, B, C]]);
    const before = Array.from(g.index!.array);
    changed(g);
    expect(Array.from(g.index!.array)).toEqual(before);
    expect(g.getAttribute('position').count).toBe(6);
  });

  it('refuses interleaved geometry with a reason', () => {
    const g = new BufferGeometry();
    const ib = new InterleavedBuffer(new Float32Array([...A, ...B, ...C, ...A, ...B, ...C]), 3);
    g.setAttribute('position', new InterleavedBufferAttribute(ib, 3, 0));
    const r = cleanupDuplicateTriangles(g);
    expect(r.changed).toBe(false);
    expect(r.changed === false && r.reason).toBeTruthy();
  });

  it('a 1 M-triangle soup with 25 % duplicates runs in well under two seconds', () => {
    const n = 250_000;
    const pos = new Float32Array(n * 4 * 9);
    let o = 0;
    for (let i = 0; i < n; i++) {
      const x = i % 1000, y = Math.floor(i / 1000);
      const t: number[][] = [[x, y, 0], [x + 1, y, 0], [x, y + 1, 0]];
      const u: number[][] = [[x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]];
      const w: number[][] = [[x, y, 1], [x + 1, y, 1], [x, y + 1, 1]];
      for (const tri of [t, u, w, t]) for (const p of tri) { pos[o++] = p[0]; pos[o++] = p[1]; pos[o++] = p[2]; }
    }
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(pos, 3));
    const t0 = performance.now();
    const r = changed(g);
    const ms = performance.now() - t0;
    expect(r.stats.trianglesAfter).toBe(n * 3);
    expect(ms).toBeLessThan(2000);
  });
});
