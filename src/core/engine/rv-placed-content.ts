// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isAssetSocket } from './rv-asset-socket';
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { identityIdOf } from './rv-decode-identity';
import { overrideAddressInReference } from './rv-asset-reference';
import { ROOT_OCCURRENCE } from './rv-node-id';

export type PlacedContentRegistry = Pick<NodeRegistry, 'getNode' | 'getPathForNode' | 'isReferenceNode'>;

export const DOCUMENT_ROOT_COMPONENT_REFUSAL = 'Components cannot be stored on the document root; add them to a node.';

/** Check the node/override write destinations without loading the GLB exporter. */
export function refuseComponentWithoutBakeLocation(registry: NodeRegistry | null | undefined, nodePath: string): string | null {
  if (!registry) return null;
  const node = registry.getNode(nodePath);
  // A path the registry does not know is not a root or placed-content write:
  // it keeps the executor's own not-found handling, as before plan-2305.
  if (!node) return null;
  if (registry.getGltfLocation(nodePath)) return null;
  if (node === registry.rootOfOccurrence(ROOT_OCCURRENCE)) return DOCUMENT_ROOT_COMPONENT_REFUSAL;
  // Added nodes and live placements acquire their glTF indices during the
  // structural bake; their component fields fold into those authored records.
  const structural = (candidate: Object3D): boolean => candidate.userData.__rvAdded === true
    || (typeof candidate.userData._layoutId === 'string' && registry.isReferenceNode(candidate));
  if (structural(node)) return null;
  let owner: Object3D | null = null;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (registry.isReferenceNode(parent)) owner = parent;
  }
  const ownerPath = owner && registry.getPathForNode(owner);
  if (owner && ownerPath && (registry.getGltfLocation(ownerPath) || structural(owner))
    && overrideAddressInReference(owner, node, identityIdOf)) return null;
  return DOCUMENT_ROOT_COMPONENT_REFUSAL;
}

/** Node-identity 9: structure belongs to the project, never to placed content. */
export function refuseAddInPlacedContent(registry: PlacedContentRegistry | null | undefined, parentPath: string): string | null {
  if (!registry) return null;
  let parent = registry.getNode(parentPath);
  if (parent && isAssetSocket(parent)) return `Cannot add a child under AssetSocket "${parentPath}"; the socket node must be a leaf.`;
  // A parent planned earlier in the same command may not exist yet. Its
  // existing ancestors still determine which document would own the new node.
  for (let path = parentPath; !parent && path.includes('/');) {
    path = path.slice(0, path.lastIndexOf('/'));
    parent = registry.getNode(path);
  }
  let owner: Object3D | null = null;
  for (let node = parent; node; node = node.parent) {
    // Reuse the registry's occurrence / AssetReference / placement markers.
    // Include the parent itself: adding a child of a reference edits its content.
    if (registry.isReferenceNode(node)) owner = node;
  }
  if (!owner) return null;
  const placement = registry.getPathForNode(owner) ?? owner.name;
  return `Cannot add nodes inside placed content (${placement}). Create it in the project instead.`;
}
