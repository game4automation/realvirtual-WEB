// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-integrate-share.ts — shared geometry across single integrations (plan-2492 F11).
 *
 * A second SINGLE integration of the same part decodes the payload anew while the base
 * already holds the content of the first: without this step the exporter writes the
 * geometry twice (measured: 96.7 -> 193.5 MB). A new occurrence therefore takes over the
 * `BufferGeometry` (and, when equal, the material) of an earlier occurrence of the SAME
 * source (`SourceSha256`) in the same tree — the exporter then writes it once.
 *
 * Only EQUAL content is shared. Equality compares the attribute VALUES and the index, not
 * counts; a geometry that was changed since the first integration is left alone, so an
 * edit of the first occurrence can never leak into the second. The tree edited here is the
 * one about to be exported as bytes (contract-bake-picking 1, 2); no chunk is touched
 * (rule 10) and nothing is reordered. Textures are compared by name, size and flip, not
 * byte for byte: a decoded image is not cheaply readable; both sides come from the same
 * source bytes, so equal slots of equal nodes are the same image unless the first occurrence
 * was edited AND kept size and name (not reachable by an override, which sets values only).
 */
import type { BufferAttribute, BufferGeometry, InterleavedBufferAttribute, Material, Mesh, Object3D, Texture } from 'three';
import { identityIdOf } from './rv-decode-identity';
import type { IntegrateLevel } from './rv-reference-integrate-map';
import { deriveLevelIds } from './rv-reference-integrate-map';

type Attribute = BufferAttribute | InterleavedBufferAttribute;

/** The plain meshes a node draws: itself, plus identity-less mesh children of a multi-primitive group. */
function meshesOf(node: Object3D): Mesh[] {
  const out: Mesh[] = [];
  const plain = (n: Object3D): n is Mesh => {
    const m = n as Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean };
    return m.isMesh === true && !m.isSkinnedMesh && !m.isInstancedMesh && !!m.geometry;
  };
  if (plain(node)) out.push(node);
  for (const child of node.children) if (!identityIdOf(child) && plain(child)) out.push(child);
  return out;
}

function sameAttribute(a: Attribute, b: Attribute): boolean {
  if (a.itemSize !== b.itemSize || a.count !== b.count || a.normalized !== b.normalized) return false;
  const aa = (a as BufferAttribute).array;
  const ba = (b as BufferAttribute).array;
  const plain = !(a as InterleavedBufferAttribute).isInterleavedBufferAttribute
    && !(b as InterleavedBufferAttribute).isInterleavedBufferAttribute;
  if (plain && aa.constructor === ba.constructor && aa.length === ba.length) {
    // Same element type: the values ARE the bytes.
    for (let i = 0; i < aa.length; i++) if (aa[i] !== ba[i]) return false;
    return true;
  }
  const getters = ['getX', 'getY', 'getZ', 'getW'] as const;
  for (let i = 0; i < a.count; i++) {
    for (let c = 0; c < a.itemSize; c++) {
      const g = getters[c]!;
      if (a[g](i) !== b[g](i)) return false;
    }
  }
  return true;
}

export function geometriesEqual(a: BufferGeometry, b: BufferGeometry): boolean {
  if (a === b) return true;
  const namesA = Object.keys(a.attributes).sort();
  const namesB = Object.keys(b.attributes).sort();
  if (namesA.length !== namesB.length || namesA.some((n, i) => n !== namesB[i])) return false;
  for (const name of namesA) {
    if (!sameAttribute(a.attributes[name] as Attribute, b.attributes[name] as Attribute)) return false;
  }
  const ia = a.index;
  const ib = b.index;
  if (!ia || !ib) return !ia && !ib;
  return sameAttribute(ia, ib);
}

function sameTexture(a: Texture | null | undefined, b: Texture | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a === b) return true;
  const ia = a.image as { width?: number; height?: number } | null;
  const ib = b.image as { width?: number; height?: number } | null;
  return a.name === b.name && a.flipY === b.flipY && a.channel === b.channel
    && a.wrapS === b.wrapS && a.wrapT === b.wrapT && a.colorSpace === b.colorSpace
    && (ia?.width ?? 0) === (ib?.width ?? 0) && (ia?.height ?? 0) === (ib?.height ?? 0);
}

const SCALAR_KEYS = [
  'type', 'name', 'side', 'transparent', 'opacity', 'alphaTest', 'depthWrite', 'depthTest', 'vertexColors',
  'roughness', 'metalness', 'emissiveIntensity', 'envMapIntensity', 'aoMapIntensity', 'normalScale',
  'flatShading', 'wireframe', 'blending',
] as const;
const COLOR_KEYS = ['color', 'emissive', 'specular', 'attenuationColor', 'sheenColor'] as const;
const MAP_KEYS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap', 'bumpMap',
  'displacementMap', 'lightMap', 'envMap', 'transmissionMap', 'thicknessMap', 'clearcoatMap', 'sheenColorMap',
] as const;

export function materialsEqual(a: Material, b: Material): boolean {
  if (a === b) return true;
  const ma = a as unknown as Record<string, unknown>;
  const mb = b as unknown as Record<string, unknown>;
  for (const key of SCALAR_KEYS) {
    const va = ma[key];
    const vb = mb[key];
    if (va && typeof va === 'object' && vb && typeof vb === 'object') {
      if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
    } else if (va !== vb) return false;
  }
  for (const key of COLOR_KEYS) {
    const ca = ma[key] as { getHex?: () => number } | undefined;
    const cb = mb[key] as { getHex?: () => number } | undefined;
    if ((ca?.getHex?.() ?? null) !== (cb?.getHex?.() ?? null)) return false;
  }
  for (const key of MAP_KEYS) {
    if (!sameTexture(ma[key] as Texture | undefined, mb[key] as Texture | undefined)) return false;
  }
  return JSON.stringify(a.userData ?? {}) === JSON.stringify(b.userData ?? {});
}

function sameMaterials(a: Material | Material[], b: Material | Material[]): boolean {
  const la = Array.isArray(a) ? a : [a];
  const lb = Array.isArray(b) ? b : [b];
  return la.length === lb.length && la.every((m, i) => materialsEqual(m, lb[i]!));
}

/** Preorder map identity id -> node of one subtree (the node itself included). */
function idMapOf(root: Object3D): Map<string, Object3D> {
  const out = new Map<string, Object3D>();
  root.traverse((n) => { const id = identityIdOf(n); if (id && !out.has(id)) out.set(id, n); });
  return out;
}

export interface ShareResult {
  /** Geometries the new occurrence now takes from an earlier one. */
  geometries: number;
  /** Materials the new occurrence now takes from an earlier one. */
  materials: number;
}

/**
 * Share the geometry (and equal materials) of the occurrence rooted at `placement` with an
 * earlier occurrence of the same source in `root`. `earlier` lists the other occurrences:
 * the node `p1` of each, found by the caller through `IntegratedReference.SourceSha256`.
 * The structure (ids, root rule) is the new occurrence's `level` — the same source has the
 * same structure, so `deriveLevelIds(p1, level)` names the nodes of the earlier one.
 */
export function shareWithEarlierOccurrences(
  placement: Object3D,
  earlier: readonly Object3D[],
  level: IntegrateLevel,
): ShareResult {
  const out: ShareResult = { geometries: 0, materials: 0 };
  if (earlier.length === 0) return out;
  const mine = idMapOf(placement);
  const mineIds = deriveLevelIds(identityIdOf(placement) ?? '', level);
  const done = new Set<Mesh>();
  for (const p1 of earlier) {
    const theirs = idMapOf(p1);
    const theirIds = deriveLevelIds(identityIdOf(p1) ?? '', level);
    for (const sourceId of level.sourceIds) {
      const mineNode = mine.get(mineIds.get(sourceId) ?? '');
      const theirNode = theirs.get(theirIds.get(sourceId) ?? '');
      if (!mineNode || !theirNode || mineNode === theirNode) continue;
      const mineMeshes = meshesOf(mineNode);
      const theirMeshes = meshesOf(theirNode);
      if (mineMeshes.length !== theirMeshes.length) continue;
      mineMeshes.forEach((m, i) => {
        const t = theirMeshes[i]!;
        if (done.has(m)) return;
        if (m.geometry !== t.geometry) {
          if (!geometriesEqual(m.geometry, t.geometry)) return;
          m.geometry = t.geometry;
          out.geometries++;
        }
        done.add(m);
        if (m.material !== t.material && sameMaterials(m.material, t.material)) {
          m.material = t.material;
          out.materials++;
        }
      });
    }
  }
  return out;
}
