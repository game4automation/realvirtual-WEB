// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Hypothetical edits are used only by the gated, lazy rename/reset planners. */
import type { Object3D } from 'three';
import { isPlacementScopeRoot, instanceScopeData, hasInstanceScopeMarker, resolvePrefixNode,
  type InstanceScopePrefixResolver } from './rv-instance-scope';

/** A hypothetical scope edit. Reading it never mutates the tree or the prefix cache. */
export interface InstanceScopeSubstitution {
  node: Object3D;
  name?: string;
  prefixNode?: unknown;
}

function referencePrefixTarget(marker: Object3D, reference: unknown, resolver?: InstanceScopePrefixResolver): Object3D | null {
  const resolved = resolver?.(marker, reference);
  if (resolved !== undefined) return resolved;
  const path = typeof reference === 'string' ? reference : (reference as { path?: unknown } | null)?.path;
  return typeof path === 'string' && path ? resolvePrefixNode(marker, path) : null;
}

/** Resolve the authored prefix target by identity, independently of the name cache. */
export function instanceScopePrefixTarget(marker: Object3D, resolver?: InstanceScopePrefixResolver): Object3D | null {
  return referencePrefixTarget(marker, instanceScopeData(marker)?.PrefixNode, resolver);
}

/** Full scope after an edit, with every prefix resolved against the unmodified tree. */
export function instanceScopeWithSubstitution(node: Object3D, edit?: InstanceScopeSubstitution, resolver?: InstanceScopePrefixResolver): string {
  const name = (n: Object3D) => n === edit?.node && edit.name !== undefined ? edit.name : n.name;
  const parts: string[] = [];
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    if (isPlacementScopeRoot(cur)) parts.push(name(cur));
    else if (hasInstanceScopeMarker(cur)) {
      const reference = cur === edit?.node && Object.prototype.hasOwnProperty.call(edit, 'prefixNode')
        ? edit.prefixNode : instanceScopeData(cur)?.PrefixNode;
      parts.push(name(referencePrefixTarget(cur, reference, resolver) ?? cur));
    }
  }
  return parts.reverse().join('.');
}

