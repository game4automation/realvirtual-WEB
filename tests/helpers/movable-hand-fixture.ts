// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D } from 'three';
import { RVMovable } from '../../src/core/engine/rv-free-body';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { EventEmitter } from '../../src/core/rv-events';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';

/** Real component and identity registry; only the renderer/viewer shell is substituted. */
export function movableFixture(root = new Object3D(), node = new Object3D()) {
  root.name ||= 'Cell'; node.name ||= 'drag_crate';
  if (!node.parent) root.add(node);
  root.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  root.traverse(n => registry.registerNode(n === root ? 'Cell' : `Cell/${n.name}`, n));
  const movable = new RVMovable(node);
  movable.init({} as ComponentContext);
  registry.register('Movable', registry.getPathForNode(node)!, movable);
  const events = new EventEmitter();
  const features = new FeatureLoader({} as RVViewer);
  let loads = 0;
  features.define({ id: 'movable', label: 'Move by hand', origin: 'core', activation: ['component:Movable'],
    load: async () => { loads++; return { activate() {} }; },
  });
  const viewer = {
    registry, currentModelRoot: root as Object3D | null, documentOpenId: 1,
    modes: { activeMode: 'hmi' }, runtime: { state: 'running', mode: 'continuous' },
    features, placements: { state: 'ready' },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    isPluginDisabled: () => false, markRenderDirty() {},
    on: events.on.bind(events), whenSceneReady: async () => {},
  };
  return { root, node, registry, movable, viewer, events, features, loads: () => loads,
    asViewer: () => viewer as unknown as RVViewer,
    dispose: () => { movable.dispose(); },
  };
}
