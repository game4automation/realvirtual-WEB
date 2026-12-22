// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Group, Object3D } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalUsageService, installCoreSignalUsageProviders } from '../../src/core/engine/rv-signal-usage-index';

export function nodeSignalsFixture() {
  // The model root sits under a scene object as in the viewer, so registry paths start with 'Scene/'.
  const root = new Group(); root.name = 'Scene'; new Group().add(root);
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const signalUsage = new SignalUsageService();
  const viewer = { registry, signalStore, signalUsage, currentModelRoot: root,
    modes: { activeMode: 'hmi' }, getPlugin: () => undefined } as unknown as RVViewer;
  registry.registerNode('Scene', root);
  installCoreSignalUsageProviders(signalUsage, viewer);
  const add = (name: string, parent: Object3D = root, rv?: Record<string, unknown>) => {
    const node = new Object3D(); node.name = name; parent.add(node);
    if (rv) node.userData.realvirtual = rv;
    registry.registerNode(NodeRegistry.computeNodePath(node), node);
    signalUsage.invalidate();
    return node;
  };
  const signal = (name: string, parent: Object3D, runtimeName = name, type = 'PLCOutputBool') => {
    const node = add(name, parent, { [type]: { Name: name } });
    signalStore.register(runtimeName, NodeRegistry.computeNodePath(node), type.endsWith('Bool') ? false : type.endsWith('Text') ? '' : 0, type);
    return node;
  };
  return { viewer, root, registry, signalStore, signalUsage, add, signal };
}
