// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { getNodeId, setNodeId } from '../../src/core/engine/rv-node-id';
import { NodeRegistry, type ComponentRef } from '../../src/core/engine/rv-node-registry';

/** Index a single-file, code-built rig. Keep explicit fixture paths and existing IDs. */
export function registerRobotDocument(registry: NodeRegistry, root: Object3D): void {
  let index = 0;
  root.traverse(node => {
    if (!getNodeId(node)) setNodeId(node, `rig-${++index}`);
    if (registry.getPathForNode(node) == null) registry.registerNode(NodeRegistry.computeNodePath(node), node);
  });
  registry.registerDocument(root);
}

/** Add a fixture node without replacing the loaded file's identity or occurrence. */
export function registerRobotNode(registry: NodeRegistry, node: Object3D, id: string, path = NodeRegistry.computeNodePath(node)): void {
  setNodeId(node, id);
  registry.registerNode(path, node);
  if (!registry.registerNodeIdInParentDocument(node)) throw new Error(`No document for ${path}`);
}

export function robotRef(registry: NodeRegistry, node: Object3D, componentType: string): ComponentRef {
  const address = registry.getAddressForNode(node);
  if (!address) throw new Error(`Unregistered robot fixture node: ${node.name}`);
  return { type: 'ComponentReference', componentType, address };
}
