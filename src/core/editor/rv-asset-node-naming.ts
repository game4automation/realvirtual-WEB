// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { NodeRegistry } from '../engine/rv-node-registry';
import { siblingNames, uniqueName } from '../engine/rv-node-naming';

/** Unique child name under a parent (Name, Name_1, Name_2 …). */
export function uniqueChildName(parent: Object3D | null, base: string): string {
  const sane = base.replace(/[^\w\- ]+/g, '_').trim() || 'CAD';
  return uniqueName(siblingNames(parent), sane);
}

// A child's registry path MUST equal what NodeRegistry.computeNodePath() will
// re-derive for it — every later getNode()/op lookup goes through computeNodePath.
// That invariant is `computeNodePath(child) === computeNodePath(parent) + '/' + name`
// for ALL parents, including an UNNAMED asset root (name === ''), where
// computeNodePath(root) === '' and computeNodePath(child) === '/child' (a leading
// empty segment). So we always join with '/'; the old `parentPath ? … : childName`
// shortcut dropped that leading slash and registered editor-created nodes at `Empty`
// while computeNodePath re-derived `/Empty`, so add-component / add-child / reparent
// on those nodes silently no-op'd (the lookup missed).
export function childPath(parent: Object3D, childName: string): string {
  return joinPaths(NodeRegistry.computeNodePath(parent), childName);
}

export function joinPaths(parentPath: string, childName: string): string {
  return `${parentPath}/${childName}`;
}
