// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { PlacedAncestorLookup } from './rv-parametric-values-field';

/**
 * The placement a family node belongs to + the family path relative to its
 * root, or null (not inside a placement). Asks the layout planner first
 * (`findPlacedAncestor`, the id `layout.setParams` accepts); without one it
 * falls back to the `_layoutId` record root.
 */
export function placementTargetOf(
  node: Object3D | null, planner?: PlacedAncestorLookup | null,
): { id: string; family: string } | null {
  if (!node) return null;
  const hit = planner?.findPlacedAncestor?.(node) ?? null;
  const names: string[] = [];
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (hit ? n === hit.root : typeof n.userData?._layoutId === 'string') {
      return { id: hit ? hit.id : (n.userData._layoutId as string), family: names.join('/') };
    }
    names.unshift(n.name);
  }
  return null;
}
