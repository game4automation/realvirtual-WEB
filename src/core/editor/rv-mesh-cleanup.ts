// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mesh-cleanup — removes EXACT duplicate triangles from one BufferGeometry.
 *
 * The pure kernel behind `editor.cleanupMeshes` (Quick Edit ▸ Mesh ▸ Clean Up).
 * No scene access: it reads a geometry and returns a NEW geometry (or says that
 * nothing changed). The apply layer (`rv-mesh-cleanup-apply`) puts the result
 * into the document through `replaceNodeGeometry`.
 *
 * What a duplicate is:
 * - Two triangles of the same geometry whose three corner POSITIONS are
 *   bit-identical (Float32 bit patterns, no epsilon) with the same winding. A
 *   cyclic rotation of the corners is the same triangle; a reverse-wound copy is
 *   NOT a duplicate (intentional double-sided sheets stay). Degenerate triangles
 *   (two corners at one position) are left alone.
 * - Same material (same `materialIndex`, or no groups): the first occurrence
 *   stays, the rest go.
 * - Different materials: the copy in the material with the FEWEST triangles in
 *   this geometry (counted before cleanup) stays — a small material is a
 *   deliberate highlight painted over the body (e.g. coloured hole walls over a
 *   grey body). Tie → the lower materialIndex. Several copies in the winning
 *   material → one stays.
 * - A group is never emptied: when the removal would leave a group with no
 *   triangle, that group keeps all of its triangles and is reported.
 *
 * The output keeps the attribute set (copied generically: itemSize, normalized,
 * array type), drops the vertices no kept triangle uses (ascending order kept),
 * and rebuilds the groups in the original group order with the original
 * materialIndex values, triangles inside each group in their original order.
 *
 * Cost: one open-addressing hash over the vertex positions (canonical vertex id
 * per position) and one over the canonical triangle keys — typed arrays only,
 * no per-triangle allocation.
 */

import { BufferAttribute, BufferGeometry } from 'three';
import { unsupportedGeometryShapeReason } from '../engine/rv-mesh-guards';

/** Version tag of the duplicate rule — part of the cache quality of a cleaned geometry. */
export const MESH_CLEANUP_VERSION = 'v1';

export interface MeshCleanupOptions {
  /**
   * Treat `geometry.groups` as material slots (default true). False: every
   * triangle counts as one material and the output has no groups — what a
   * mesh with a single (non-array) material draws.
   */
  readonly useGroups?: boolean;
}

export interface MeshCleanupStats {
  trianglesBefore: number;
  trianglesAfter: number;
  /** Removed copies whose kept twin is in the same material. */
  removedSameMaterial: number;
  /** Removed copies whose kept twin is in another (smaller) material. */
  removedCrossMaterial: number;
  /** Removed triangles per materialIndex (only indices with removals). */
  perMaterial: Record<number, number>;
  /** Group indices that kept their triangles because removal would have emptied them. */
  keptToAvoidEmptyGroup: number[];
  verticesBefore: number;
  verticesAfter: number;
}

export type MeshCleanupResult =
  | { readonly changed: true; readonly geometry: BufferGeometry; readonly stats: MeshCleanupStats }
  | { readonly changed: false; readonly stats: MeshCleanupStats; readonly reason?: string };

/** Groups do not partition the triangles (overlap, gap, or not on triangle boundaries). */
export const MESH_CLEANUP_GROUP_LAYOUT = 'group-layout';
/** A narrowed draw range — the drawn part is not the whole geometry. */
export const MESH_CLEANUP_DRAW_RANGE = 'draw-range';
/** Not a triangle list. */
export const MESH_CLEANUP_NO_TRIANGLES = 'no-triangles';

/** Why `geometry` cannot be cleaned, or null. */
export function meshCleanupSkipReason(geometry: BufferGeometry): string | null {
  const shape = unsupportedGeometryShapeReason(geometry);
  if (shape) return shape;
  const pos = geometry.getAttribute('position');
  const n = geometry.index ? geometry.index.count : pos.count;
  if (n < 3 || n % 3 !== 0) return MESH_CLEANUP_NO_TRIANGLES;
  if (geometry.drawRange.start !== 0 || (geometry.drawRange.count !== Infinity && geometry.drawRange.count < n)) {
    return MESH_CLEANUP_DRAW_RANGE;
  }
  return null;
}

function emptyStats(triangles: number, vertices: number): MeshCleanupStats {
  return {
    trianglesBefore: triangles, trianglesAfter: triangles,
    removedSameMaterial: 0, removedCrossMaterial: 0, perMaterial: {},
    keptToAvoidEmptyGroup: [], verticesBefore: vertices, verticesAfter: vertices,
  };
}

function nextPow2(n: number): number {
  let p = 16;
  while (p < n) p *= 2;
  return p;
}

/** 32-bit mix of three uint32 words. */
function hash3(x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y ^ 0x7f4a7c15, 0x85ebca77) ^ Math.imul(z ^ 0x165667b1, 0xc2b2ae3d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}

/** Position bit patterns as uint32 triples (a view when the attribute is plain Float32). */
function positionBits(geometry: BufferGeometry): Uint32Array {
  const pos = geometry.getAttribute('position') as BufferAttribute;
  const arr = pos.array as ArrayLike<number> & { buffer?: ArrayBuffer; byteOffset?: number };
  if (arr instanceof Float32Array && pos.itemSize === 3 && !pos.normalized) {
    return new Uint32Array(arr.buffer, arr.byteOffset, pos.count * 3);
  }
  const f = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    f[i * 3] = pos.getX(i);
    f[i * 3 + 1] = pos.getY(i);
    f[i * 3 + 2] = pos.getZ(i);
  }
  return new Uint32Array(f.buffer);
}

/** Canonical vertex id per vertex: the first vertex with the same position bits. */
function canonicalVertices(bits: Uint32Array, count: number): Uint32Array {
  const canon = new Uint32Array(count);
  const size = nextPow2(count * 2);
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  for (let v = 0; v < count; v++) {
    const x = bits[v * 3], y = bits[v * 3 + 1], z = bits[v * 3 + 2];
    let slot = hash3(x, y, z) & mask;
    for (;;) {
      const u = table[slot];
      if (u === -1) { table[slot] = v; canon[v] = v; break; }
      if (bits[u * 3] === x && bits[u * 3 + 1] === y && bits[u * 3 + 2] === z) { canon[v] = u; break; }
      slot = (slot + 1) & mask;
    }
  }
  return canon;
}

/**
 * Triangle → group index, or null when the groups do not partition the
 * triangles. `groups` is the geometry's group table; `indexCount` its index length.
 */
function triangleGroups(
  groups: ReadonlyArray<{ start: number; count: number }>, indexCount: number, triCount: number,
): Int32Array | null {
  const triGroup = new Int32Array(triCount).fill(-1);
  for (let g = 0; g < groups.length; g++) {
    const start = groups[g].start;
    const count = Number.isFinite(groups[g].count) ? groups[g].count : indexCount - start;
    if (start < 0 || count < 0 || start % 3 !== 0 || count % 3 !== 0 || start + count > indexCount) return null;
    for (let t = start / 3, end = (start + count) / 3; t < end; t++) {
      if (triGroup[t] !== -1) return null; // overlap
      triGroup[t] = g;
    }
  }
  for (let t = 0; t < triCount; t++) if (triGroup[t] === -1) return null; // gap
  return triGroup;
}

/**
 * Remove the exact duplicate triangles of `geometry` (see the module doc).
 * Returns `changed: false` (with a `reason` when the geometry was not
 * examined) when there is nothing to remove; the input is never modified.
 */
export function cleanupDuplicateTriangles(geometry: BufferGeometry, opts: MeshCleanupOptions = {}): MeshCleanupResult {
  const pos = geometry.getAttribute('position');
  const vertexCount = pos?.count ?? 0;
  const index = geometry.index;
  const indexCount = index ? index.count : vertexCount;
  const triCount = Math.floor(indexCount / 3);
  const reason = meshCleanupSkipReason(geometry);
  if (reason) return { changed: false, stats: emptyStats(triCount, vertexCount), reason };

  const idx: ArrayLike<number> | null = index ? index.array : null;
  const corner = (k: number): number => (idx ? idx[k] : k);

  // ── groups → material per triangle ──
  const useGroups = opts.useGroups !== false && geometry.groups.length > 0;
  const groups = useGroups ? geometry.groups : [{ start: 0, count: indexCount, materialIndex: 0 }];
  let triGroup: Int32Array;
  if (useGroups) {
    const tg = triangleGroups(groups, indexCount, triCount);
    if (!tg) return { changed: false, stats: emptyStats(triCount, vertexCount), reason: MESH_CLEANUP_GROUP_LAYOUT };
    triGroup = tg;
  } else {
    triGroup = new Int32Array(triCount); // all group 0
  }
  const groupMat = new Int32Array(groups.length);
  for (let g = 0; g < groups.length; g++) groupMat[g] = groups[g].materialIndex ?? 0;
  const groupTris = new Int32Array(groups.length);
  for (let t = 0; t < triCount; t++) groupTris[triGroup[t]]++;
  const matTris = new Map<number, number>();
  for (let g = 0; g < groups.length; g++) matTris.set(groupMat[g], (matTris.get(groupMat[g]) ?? 0) + groupTris[g]);
  const groupMatTris = new Float64Array(groups.length);
  for (let g = 0; g < groups.length; g++) groupMatTris[g] = matTris.get(groupMat[g])!;

  // ── canonical triangle keys → duplicate sets ──
  const canon = canonicalVertices(positionBits(geometry), vertexCount);
  const keys = new Uint32Array(triCount * 3);
  const rep = new Int32Array(triCount).fill(-1); // representative (first occurrence) of the set, -1 = degenerate
  const setSize = new Int32Array(triCount);
  const size = nextPow2(triCount * 2);
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  let anyDup = false;
  for (let t = 0; t < triCount; t++) {
    const a = canon[corner(t * 3)], b = canon[corner(t * 3 + 1)], c = canon[corner(t * 3 + 2)];
    if (a === b || b === c || a === c) continue; // degenerate: out of scope
    let k0: number, k1: number, k2: number;
    if (a < b && a < c) { k0 = a; k1 = b; k2 = c; } else if (b < c) { k0 = b; k1 = c; k2 = a; } else { k0 = c; k1 = a; k2 = b; }
    keys[t * 3] = k0; keys[t * 3 + 1] = k1; keys[t * 3 + 2] = k2;
    let slot = hash3(k0, k1, k2) & mask;
    for (;;) {
      const u = table[slot];
      if (u === -1) { table[slot] = t; rep[t] = t; setSize[t] = 1; break; }
      if (keys[u * 3] === k0 && keys[u * 3 + 1] === k1 && keys[u * 3 + 2] === k2) {
        rep[t] = u; setSize[u]++; anyDup = true; break;
      }
      slot = (slot + 1) & mask;
    }
  }
  if (!anyDup) return { changed: false, stats: emptyStats(triCount, vertexCount) };

  // ── winning material per set: fewest triangles, tie → lower materialIndex ──
  const bestGroupOf = new Int32Array(triCount).fill(-1); // per representative: a group of the winning material
  for (let t = 0; t < triCount; t++) {
    const r = rep[t];
    if (r < 0 || setSize[r] < 2) continue;
    const g = triGroup[t];
    const cur = bestGroupOf[r];
    if (cur === -1) { bestGroupOf[r] = g; continue; }
    const n = groupMatTris[g], m = groupMatTris[cur];
    if (n < m || (n === m && groupMat[g] < groupMat[cur])) bestGroupOf[r] = g;
  }
  // 0 = keep, 1 = removed (same material as the kept copy), 2 = removed (other material)
  const removed = new Uint8Array(triCount);
  const keptOf = new Uint8Array(triCount); // per representative: the winning copy is placed
  const removedInGroup = new Int32Array(groups.length);
  for (let t = 0; t < triCount; t++) {
    const r = rep[t];
    if (r < 0 || setSize[r] < 2) continue;
    const winMat = groupMat[bestGroupOf[r]];
    const myMat = groupMat[triGroup[t]];
    if (myMat === winMat && keptOf[r] === 0) { keptOf[r] = 1; continue; }
    removed[t] = myMat === winMat ? 1 : 2;
    removedInGroup[triGroup[t]]++;
  }
  // Never empty a group: a group that would lose every triangle keeps them all.
  const keptToAvoidEmptyGroup: number[] = [];
  for (let g = 0; g < groups.length; g++) {
    if (groupTris[g] > 0 && removedInGroup[g] === groupTris[g]) {
      keptToAvoidEmptyGroup.push(g);
      removedInGroup[g] = 0;
    }
  }
  if (keptToAvoidEmptyGroup.length > 0) {
    const restore = new Uint8Array(groups.length);
    for (const g of keptToAvoidEmptyGroup) restore[g] = 1;
    for (let t = 0; t < triCount; t++) if (removed[t] !== 0 && restore[triGroup[t]] === 1) removed[t] = 0;
  }

  // ── stats ──
  let removedSame = 0, removedCross = 0;
  const perMaterial: Record<number, number> = {};
  for (let t = 0; t < triCount; t++) {
    if (removed[t] === 0) continue;
    if (removed[t] === 1) removedSame++; else removedCross++;
    const m = groupMat[triGroup[t]];
    perMaterial[m] = (perMaterial[m] ?? 0) + 1;
  }
  const removedTotal = removedSame + removedCross;
  if (removedTotal === 0) {
    const stats = emptyStats(triCount, vertexCount);
    stats.keptToAvoidEmptyGroup = keptToAvoidEmptyGroup;
    return { changed: false, stats };
  }

  // ── build: kept triangles per group in group order, vertices compacted ──
  const used = new Uint8Array(vertexCount);
  for (let t = 0; t < triCount; t++) {
    if (removed[t] !== 0) continue;
    used[corner(t * 3)] = 1; used[corner(t * 3 + 1)] = 1; used[corner(t * 3 + 2)] = 1;
  }
  const remap = new Uint32Array(vertexCount);
  let newVertexCount = 0;
  for (let v = 0; v < vertexCount; v++) if (used[v]) remap[v] = newVertexCount++;

  const out = new BufferGeometry();
  out.name = geometry.name;
  for (const name of Object.keys(geometry.attributes)) {
    const src = geometry.attributes[name] as BufferAttribute;
    const item = src.itemSize;
    const Ctor = (src.array as unknown as { constructor: new (n: number) => ArrayLike<number> }).constructor;
    const arr = new Ctor(newVertexCount * item) as unknown as Float32Array;
    const s = src.array as ArrayLike<number>;
    for (let v = 0; v < vertexCount; v++) {
      if (!used[v]) continue;
      const o = remap[v] * item, i = v * item;
      for (let k = 0; k < item; k++) arr[o + k] = s[i + k];
    }
    const attr = new BufferAttribute(arr, item, src.normalized);
    attr.name = src.name;
    out.setAttribute(name, attr);
  }
  const keptTris = triCount - removedTotal;
  const newIndex = newVertexCount < 65536 ? new Uint16Array(keptTris * 3) : new Uint32Array(keptTris * 3);
  let at = 0;
  const writeRange = (t0: number, t1: number): void => {
    for (let t = t0; t < t1; t++) {
      if (removed[t] !== 0) continue;
      newIndex[at++] = remap[corner(t * 3)];
      newIndex[at++] = remap[corner(t * 3 + 1)];
      newIndex[at++] = remap[corner(t * 3 + 2)];
    }
  };
  if (useGroups) {
    for (let g = 0; g < groups.length; g++) {
      const start = groups[g].start;
      const count = Number.isFinite(groups[g].count) ? groups[g].count : indexCount - start;
      const begin = at;
      writeRange(start / 3, (start + count) / 3);
      out.addGroup(begin, at - begin, groupMat[g]);
    }
  } else {
    writeRange(0, triCount);
  }
  out.setIndex(new BufferAttribute(newIndex, 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();

  return {
    changed: true,
    geometry: out,
    stats: {
      trianglesBefore: triCount,
      trianglesAfter: keptTris,
      removedSameMaterial: removedSame,
      removedCrossMaterial: removedCross,
      perMaterial,
      keptToAvoidEmptyGroup,
      verticesBefore: vertexCount,
      verticesAfter: newVertexCount,
    },
  };
}
