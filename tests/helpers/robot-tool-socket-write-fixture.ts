// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Group, Object3D, Scene } from 'three';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { RV_CARRIED_ROOT_KEYS_KEY } from '../../src/core/engine/rv-carried-root-keys';
import '../../src/core/engine/rv-robot-ik';
import type { RVViewer } from '../../src/core/rv-viewer';

export function toolSocketWriteFixture(placed: 'none' | 'inner' | 'carried' = 'none') {
  const scene = new Scene(), root = new Group(); root.name = 'Cell'; scene.add(root);
  const add = (parent: Object3D, name: string, id: string, components = {}) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = components;
    setNodeId(node, id); parent.add(node); return node;
  };
  const placement = add(root, 'Placement', 'placement', { AssetReference: { assetId: 'robot' } });
  const robot = add(placed === 'inner' ? placement : root, 'Robot', 'robot', { RobotIK: { ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' } } });
  const socket = add(robot, 'Socket', 'socket', { AssetSocket: {} });
  const plain = add(robot, 'Plain', 'plain');
  const other = add(root, 'Other', 'other', { AssetReference: { assetId: 'other' } });
  const foreign = add(other, 'ForeignSocket', 'socket', { AssetSocket: {} });
  const registry = new NodeRegistry(); registry.registerDocument(root);
  if (placed === 'inner') registry.registerOccurrence(placement, 'placement');
  if (placed === 'carried') {
    robot.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['RobotIK'];
    registry.registerOccurrence(robot, 'robot', { contentRootId: 'rig-root' });
  }
  registry.registerOccurrence(other, 'other');
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const path = NodeRegistry.computeNodePath(robot);
  const viewer = { scene, registry, currentModelRoot: root, documentOpenId: 1,
    modes: { activeMode: 'viewer' }, signalStore: null, transportManager: null,
    getPlugin: () => undefined, emit() {}, on: () => () => {}, markRenderDirty() {}, markShadowsDirty() {},
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
  } as unknown as RVViewer;
  return { viewer, registry, root, robot, socket, plain, foreign, path, context: { registry, node: robot } };
}
