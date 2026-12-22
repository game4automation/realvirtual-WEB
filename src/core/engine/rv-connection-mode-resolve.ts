// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVConnectionMode } from './rv-connection-mode';
import { forEachOwnedNode } from './rv-reference-scope';

/** The resolver needs the open document, never a scene-wide registry alone. */
export interface MainConnectionModeHost {
  readonly currentModelRoot: Object3D | null;
  readonly registry: NodeRegistry | null;
}

/** Main-document instances in depth-first document order, excluding reference scopes.
 * The Problems owner uses this same inventory to diagnose duplicates after scene-ready.
 */
export function mainConnectionModes(viewer: MainConnectionModeHost): RVConnectionMode[] {
  const { currentModelRoot: root, registry } = viewer;
  if (!root || !registry) return [];
  const byNode = new Map<Object3D, RVConnectionMode[]>();
  for (const { instance } of registry.getAll<RVConnectionMode>('ConnectionMode')) {
    const instances = byNode.get(instance.node) ?? [];
    instances.push(instance);
    byNode.set(instance.node, instances);
  }
  const result: RVConnectionMode[] = [];
  forEachOwnedNode(root, node => { result.push(...(byNode.get(node) ?? [])); }, root);
  return result;
}

/** Only the first ConnectionMode in the main document decides; absent stays absent.
 * Pure: rendering the settings group never reports Problems or mutates a document.
 */
export function resolveMainConnectionMode(viewer: MainConnectionModeHost): RVConnectionMode | null {
  return mainConnectionModes(viewer)[0] ?? null;
}
