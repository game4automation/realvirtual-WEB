// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { materialIsContentOf } from '../engine/rv-component-registry';
import { planMaterialAssignment } from './rv-asset-material';
import type { NodeRegistry } from '../engine/rv-node-registry';

export const PAINT_SIGN_REFUSED = "A sign's picture is changed with 'Choose sign…', not by painting";

export function contentOwnerOf(mesh: Object3D): Object3D | null {
  for (let n: Object3D | null = mesh; n; n = n.parent) {
    if (Object.keys(n.userData.realvirtual ?? {}).some(materialIsContentOf)) return n;
  }
  return null;
}

export function planContentMaterial(registry: NodeRegistry | null | undefined, paths: string[], options?: { asContentOwner?: boolean }) {
  const plan = registry ? planMaterialAssignment(registry, paths) : {
    nodePaths: [], targets: [], skipped: paths.map(path => ({ path, reason: 'unresolved' as const })),
  };
  let contentMeshesSkipped = 0;
  let contentRefusal: string | undefined;
  if (!options?.asContentOwner && registry) {
    if (paths.some(path => { const n = registry.getNode(path); return n && contentOwnerOf(n); })) {
      contentRefusal = PAINT_SIGN_REFUSED;
      plan.targets = [];
    } else {
      plan.targets = plan.targets.filter(t => { if (!contentOwnerOf(t.mesh)) return true; contentMeshesSkipped++; return false; });
    }
  }
  return { ...plan, contentMeshesSkipped, contentRefusal };
}
