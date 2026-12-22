// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Material, Mesh, Object3D, Texture } from 'three';

type Resource = Material | Texture;

// Only the fresh GLB decode establishes ownership. A runtime material can
// borrow a preset, an overlay or another document's map at any later time.
const decoded = new WeakMap<Material, Set<Texture>>();

export function noteDecodedMesh(node: Object3D) {
  const mesh = node as Mesh;
  if (!mesh.isMesh) return;
  const m = mesh.material;
  if (Array.isArray(m)) m.forEach(note);
  else note(m);
}

function note(m: Material) {
  if (m && !decoded.has(m) && !m.userData?._rvShared) decoded.set(m, collectLiveMaps(m));
}

/** The authoring path keeps the decoded tree and never makes a bake. */
export function collectDecodedMaps(m: Material, out: Set<Texture>) {
  decoded.get(m)?.forEach(t => out.add(t));
}

/** Include extension slots as well as standard PBR maps. Environment maps
 * and render targets have separate owners, even if set before the bake. */
export function collectLiveMaps(m: Material, out = new Set<Texture>()) {
  for (const key of Object.keys(m)) {
    const t = (m as unknown as Record<string, Texture | null>)[key];
    if (key !== 'envMap' && t?.isTexture && !t.isRenderTargetTexture) out.add(t);
  }
  return out;
}

// One reference per destructive bake. The asset's own instance count covers
// every placement and its cache entry, including a bake kept across a reload.
// Zero remains a weak marker for the subsequent subtree teardown of keep meshes.
const owners = new WeakMap<Resource, number>();

export function managedByBake(r: Resource) {
  return owners.has(r);
}

export type BakeRefs = Set<Resource>;

function add(refs: BakeRefs, r: Resource) {
  if (refs.has(r)) return;
  refs.add(r);
  owners.set(r, (owners.get(r) ?? 0) + 1);
}

export function retainMaterial(refs: BakeRefs, m: Material) {
  const maps = decoded.get(m);
  if (!maps || m.userData._rvShared) return;
  add(refs, m);
  for (const t of maps) if (!t.userData._rvShared) add(refs, t);
}

export function releaseBakeRefs(refs: BakeRefs) {
  for (const r of refs) {
    const left = owners.get(r)! - 1;
    owners.set(r, left);
    // Texture clones can share a Source outside this asset. Release the GPU
    // handle, leaving the image intact for any other sampler using it.
    if (!left && !r.userData._rvShared) r.dispose();
  }
  refs.clear();
}
