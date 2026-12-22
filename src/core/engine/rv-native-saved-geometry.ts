// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D, Mesh } from 'three';
import { checkNativeGeometry, checkNativeTransforms, nativeHashResources, NativeCheckError } from './rv-parametric-native';
import { childNamed, rawParametricExtras, resolveFamilyInputs } from './rv-parametric-family';
import { canonicalJSON } from './rv-parametric-hash';

// The destructive bake transfers userData by reference, but drops base parts
// and unclaimed generated nodes. Retain only the comparison, never that tree.
const savedMatches = new WeakMap<object, { definition: string; matches: boolean }>();

/** The existing variant-path test: current input hash + a saved generated root. */
async function hasMatchingSavedNativeGeometry(node: Object3D): Promise<boolean> {
  const inputs = await resolveFamilyInputs(node);
  return inputs.inputHash === inputs.family.extras.BakedInputHash
    && !!childNamed(node, inputs.family.generatedRootName);
}

/** Capture before pre-bake hooks remove parts and the bake prunes generated data. */
export async function rememberSavedNativeGeometry(root: Object3D): Promise<void> {
  const families: Object3D[] = [];
  root.traverse(node => {
    if (node.userData?.realvirtual?.ParametricComponent?.Runtime === 'Three') families.push(node);
  });
  for (const node of families) {
    const raw = rawParametricExtras(node) as object;
    try {
      const definition = canonicalJSON([raw, nativeHashResources([])]);
      const matches = await hasMatchingSavedNativeGeometry(node);
      savedMatches.set(raw, { definition, matches });
    }
    catch { /* Invalid inputs still need the editor; loading never runs code. */ }
  }
}

/** A changed definition or runner cannot reuse the comparison. Nothing is serialized. */
export async function savedNativeGeometryMatches(node: Object3D): Promise<boolean> {
  try {
    const raw = rawParametricExtras(node);
    if (raw && typeof raw === 'object') {
      const saved = savedMatches.get(raw);
      if (saved && saved.definition === canonicalJSON([raw, nativeHashResources([])])) return saved.matches;
    }
    return await hasMatchingSavedNativeGeometry(node);
  }
  catch { return false; }
}

/** Saved generated data is usable without a code grant. Apply the same geometry
 * representation and finite-transform checks before merge, bounds or bake,
 * and recheck the merged representation before handing it to other consumers.
 * No normalization, scaling, naming pass or ownership transfer on loaded data.
 * Serialized GLB primitives/materials are display data, never a runner result:
 * the loader and primitive merger may legitimately represent them as Material[].
 * Saving that loaded tree writes those groups as primitives again. Preserve
 * this round trip; one material per mesh is an executed-result restriction in
 * prepareNativeResult, not a ban on displaying saved multi-material data. */
export function checkSavedNativeGeometry(root: Object3D): void {
  const checked = new Set<object>();
  root.traverse(family => {
    const pc = family.userData?.realvirtual?.ParametricComponent;
    if (!pc || pc.Runtime === undefined || pc.Runtime === 'Sandbox') return;
    const generated = family.children.find(n => n.name === (pc.GeneratedRoot ?? '_Generated'));
    if (!generated) return;
    generated.traverse(node => {
      // GLTFLoader can come from another Three module instance (optimized
      // addons, embeds). These are deserialized data: check the loader's node
      // types, not JS constructor identity. Executed results retain the exact
      // class check in prepareNativeResult. Special mesh types are refused too.
      const mesh = node as Mesh & { isInstancedMesh?: boolean; isSkinnedMesh?: boolean; isBatchedMesh?: boolean };
      if (!['Group', 'Object3D', 'Mesh'].includes(node.type)
          || mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.isBatchedMesh) {
        throw new NativeCheckError('parametric-native-unsupported', `Saved component geometry contains ${node.type}`);
      }
      if ((node as Mesh).isMesh) {
        const geometry = (node as Mesh).geometry;
        if (!checked.has(geometry)) { checkNativeGeometry(geometry, node.name); checked.add(geometry); }
      }
    });
    checkNativeTransforms(generated, n => n.name, true);
  });
}
