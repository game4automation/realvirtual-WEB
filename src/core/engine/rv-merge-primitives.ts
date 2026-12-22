// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-merge-primitives — one three.js Mesh per glTF mesh (plan-783 follow-up).
 *
 * A CAD converter (and Unity's UnityGltf export) writes a multi-material object (body + coloured hole walls) as ONE glTF node
 * with ONE glTF mesh of several primitives. three's GLTFLoader turns that into a Group (the
 * node: name, extras, NodeId) with one child Mesh per primitive (`<name>`, `<name>_1`, …).
 * Each child is an open shell on its own and is picked / listed / selected separately.
 *
 * `mergeMultiPrimitiveGroups` replaces such a Group by ONE multi-material Mesh: merged
 * geometry with `geometry.groups`, a material array, and the Group's own name, userData
 * (extras, NodeId), transform, parent slot and non-primitive children. The loader-made
 * primitive children are not authored nodes (node-identity: they have no glTF node, no
 * NodeId of their own); the merged mesh carries the authored node's identity.
 *
 * Runs for EVERY GLB parse (plan-783 scope correction): the parse wrapper
 * `parseGlbCollectingResources` applies it on every load path (main model, ModelCache /
 * placements, subtree parse, editor). Files saved by the web hold no loader children (the
 * merged mesh is exported back as one multi-primitive mesh). GLTFExporter writes a multi-material Mesh
 * back as one glTF mesh with several primitives that share the attribute accessors; the
 * shared-attribute path below rebuilds exactly the same geometry from that on reload.
 *
 * Left alone (kept as loaded): skinned / instanced / morphed meshes, points and lines,
 * primitives with differing attribute sets or index presence, interleaved attributes,
 * geometry that already has groups or a narrowed draw range, children with a transform.
 */

import {
  BufferAttribute,
  BufferGeometry,
  Mesh,
  type Material,
  type Object3D,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** GLTFLoader's `parser.associations` value shape (only what is read here). */
export interface PrimitiveAssociation {
  nodes?: number;
  meshes?: number;
  primitives?: number;
}

export type AssociationMap = Map<Object3D, PrimitiveAssociation | undefined>;

export interface MergePrimitivesStats {
  /** Groups replaced by one multi-material mesh. */
  merged: number;
  /** Primitive child meshes that disappeared (the `_1/_2` nodes). */
  removedMeshes: number;
  /** Candidate groups left as loaded (see the skip rules). */
  skipped: number;
}

interface AttrLike {
  isInterleavedBufferAttribute?: boolean;
  itemSize: number;
  normalized: boolean;
  array: ArrayLike<number> & { constructor: unknown };
  count: number;
}

function isIdentityTransform(o: Object3D): boolean {
  return o.position.x === 0 && o.position.y === 0 && o.position.z === 0
    && o.quaternion.x === 0 && o.quaternion.y === 0 && o.quaternion.z === 0 && o.quaternion.w === 1
    && o.scale.x === 1 && o.scale.y === 1 && o.scale.z === 1;
}

/** The primitive child meshes of `g`, or null when `g` is not a loader-made primitive group. */
function primitiveChildren(g: Object3D, associations: AssociationMap | undefined): Mesh[] | null {
  if ((g as Mesh).isMesh || g.children.length < 2) return null;
  if (associations) {
    const a = associations.get(g);
    if (!a || a.meshes === undefined) return null;
    const prims = g.children.filter((c) => {
      const ca = associations.get(c);
      return !!ca && ca.meshes === a.meshes && ca.primitives !== undefined;
    }) as Mesh[];
    return prims.length >= 2 ? prims : null;
  }
  // No parser at hand: a loader-made primitive group holds ONLY meshes, none of which is a
  // named glTF node (GLTFLoader stamps `userData.name` on every named node).
  if ((g as { type?: string }).type !== 'Group') return null;
  for (const c of g.children) {
    if (!(c as Mesh).isMesh || c.children.length > 0) return null;
    if ((c.userData as Record<string, unknown>)?.name !== undefined) return null;
  }
  return [...g.children] as Mesh[]; // a copy: the merge empties `g.children`
}

/** Why `prims` cannot be merged, or null. */
function skipReason(prims: Mesh[]): string | null {
  const first = prims[0].geometry as BufferGeometry;
  const names = Object.keys(first.attributes).sort();
  for (const m of prims) {
    const mm = m as Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean };
    if (mm.isSkinnedMesh || mm.isInstancedMesh || mm.type !== 'Mesh') return 'exotic mesh';
    if (Array.isArray(m.material)) return 'material array';
    if (m.children.length > 0 || !isIdentityTransform(m)) return 'transformed primitive';
    const g = m.geometry as BufferGeometry;
    if (!g || Object.keys(g.morphAttributes ?? {}).length > 0) return 'morph';
    if (g.groups.length > 0) return 'groups';
    if (g.drawRange.start !== 0 || g.drawRange.count !== Infinity) return 'draw range';
    if ((g.index === null) !== (first.index === null)) return 'index mix';
    const own = Object.keys(g.attributes).sort();
    if (own.length !== names.length || own.some((n, i) => n !== names[i])) return 'attribute set';
    for (const n of names) {
      const a = g.attributes[n] as unknown as AttrLike;
      const b = first.attributes[n] as unknown as AttrLike;
      if (a.isInterleavedBufferAttribute || b.isInterleavedBufferAttribute) return 'interleaved';
      if (a.itemSize !== b.itemSize || a.normalized !== b.normalized || a.array.constructor !== b.array.constructor) {
        return 'attribute layout';
      }
    }
  }
  return null;
}

/**
 * Primitives that draw from the SAME attribute objects (what GLTFExporter writes for a
 * multi-material mesh, and what GLTFLoader's accessor cache hands back): one attribute
 * set — compacted to the vertices the indices use, in ascending order — and the index
 * lists concatenated. Null when the attributes are not all shared or not indexed.
 */
function mergeSharedAttributes(geoms: BufferGeometry[]): BufferGeometry | null {
  const first = geoms[0];
  if (!first.index) return null;
  const names = Object.keys(first.attributes);
  for (const g of geoms) for (const n of names) if (g.attributes[n] !== first.attributes[n]) return null;

  const vertexCount = first.attributes.position?.count ?? (first.attributes[names[0]] as BufferAttribute).count;
  const used = new Uint8Array(vertexCount);
  let total = 0;
  for (const g of geoms) {
    const idx = g.index!.array;
    for (let i = 0; i < idx.length; i++) used[idx[i]] = 1;
    total += idx.length;
  }
  let usedCount = 0;
  const remap = new Uint32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) if (used[v]) remap[v] = usedCount++;

  const out = new BufferGeometry();
  for (const n of names) {
    const src = first.attributes[n] as BufferAttribute;
    if (usedCount === vertexCount) { out.setAttribute(n, src); continue; }
    const Ctor = (src.array as unknown as { constructor: new (n: number) => ArrayLike<number> }).constructor;
    const arr = new Ctor(usedCount * src.itemSize) as unknown as Float32Array;
    for (let v = 0; v < vertexCount; v++) {
      if (!used[v]) continue;
      const o = remap[v] * src.itemSize;
      const s = v * src.itemSize;
      for (let k = 0; k < src.itemSize; k++) arr[o + k] = (src.array as ArrayLike<number>)[s + k];
    }
    out.setAttribute(n, new BufferAttribute(arr, src.itemSize, src.normalized));
  }
  const index = usedCount > 65535 ? new Uint32Array(total) : new Uint16Array(total);
  let at = 0;
  geoms.forEach((g, i) => {
    const idx = g.index!.array;
    const start = at;
    for (let k = 0; k < idx.length; k++) index[at++] = remap[idx[k]];
    out.addGroup(start, idx.length, i);
  });
  out.setIndex(new BufferAttribute(index, 1));
  return out;
}

/**
 * Replace every loader-made primitive Group in `root`'s subtree (root included when it has
 * a parent to take the merged mesh) by one multi-material Mesh. With `associations` (GLTFLoader's `parser.associations`, while the
 * parser is alive) detection is exact and the map is kept consistent: the merged mesh takes
 * the Group's association (`nodes`, `meshes`), Group and primitives are removed from it.
 */
export function mergeMultiPrimitiveGroups(root: Object3D, associations?: AssociationMap, visit?: (node: Object3D) => void): MergePrimitivesStats {
  const stats: MergePrimitivesStats = { merged: 0, removedMeshes: 0, skipped: 0 };
  const candidates: { g: Object3D; prims: Mesh[] }[] = [];
  root.traverse((node) => {
    visit?.(node);
    const prims = primitiveChildren(node, associations);
    if (prims) candidates.push({ g: node, prims });
  });
  if (candidates.length === 0) return stats;

  // Clones of one glTF mesh (a part used by several nodes) share their geometries; they
  // share the merged geometry too.
  const mergedCache = new Map<string, BufferGeometry | null>();
  const oldGeometries = new Set<BufferGeometry>();

  for (const { g, prims } of candidates) {
    const parent = g.parent;
    if (!parent || skipReason(prims)) { stats.skipped++; continue; }
    const geoms = prims.map((m) => m.geometry as BufferGeometry);
    const key = geoms.map((x) => x.uuid).join('|');
    let geometry = mergedCache.get(key);
    if (geometry === undefined) {
      geometry = mergeSharedAttributes(geoms) ?? mergeGeometries(geoms, true);
      if (geometry) {
        geometry.name = geoms[0].name;
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
      }
      mergedCache.set(key, geometry);
    }
    if (!geometry) { stats.skipped++; continue; }

    const mesh = new Mesh(geometry, prims.map((m) => m.material as Material));
    mesh.name = g.name;
    mesh.userData = g.userData;
    mesh.position.copy(g.position);
    mesh.quaternion.copy(g.quaternion);
    mesh.scale.copy(g.scale);
    mesh.matrix.copy(g.matrix);
    mesh.matrixWorld.copy(g.matrixWorld);
    mesh.matrixAutoUpdate = g.matrixAutoUpdate;
    mesh.visible = g.visible;
    mesh.layers.mask = g.layers.mask;
    mesh.renderOrder = prims[0].renderOrder;
    mesh.castShadow = prims.some((m) => m.castShadow);
    mesh.receiveShadow = prims.some((m) => m.receiveShadow);
    mesh.frustumCulled = prims.every((m) => m.frustumCulled);

    // Authored children of the node (glTF children of a node that also has a mesh) move
    // over in their order; the primitive meshes are dropped.
    const primSet = new Set<Object3D>(prims);
    for (const c of [...g.children]) {
      if (primSet.has(c)) { g.remove(c); continue; }
      mesh.add(c);
    }
    // Same parent slot (sibling order is load-bearing for paths and the op log).
    const slot = parent.children.indexOf(g);
    parent.children[slot] = mesh;
    mesh.parent = parent;
    g.parent = null;

    if (associations) {
      const a = associations.get(g);
      associations.delete(g);
      for (const p of prims) associations.delete(p);
      if (a) associations.set(mesh, { ...a });
    }
    for (const x of geoms) oldGeometries.add(x);
    stats.merged++;
    stats.removedMeshes += prims.length;
  }

  if (oldGeometries.size > 0) {
    const inUse = new Set<BufferGeometry>();
    root.traverse((n) => { if ((n as Mesh).isMesh) inUse.add((n as Mesh).geometry as BufferGeometry); });
    for (const x of oldGeometries) if (!inUse.has(x)) x.dispose();
  }
  return stats;
}
