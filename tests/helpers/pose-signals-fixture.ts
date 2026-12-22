// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene } from 'three';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { RVPoseSignals } from '../../src/core/engine/rv-pose-signals';
import { applySchema, resolveComponentRefs, type ComponentContext } from '../../src/core/engine/rv-component-registry';

/** PoseSignals test double: registry/store and scene roots, with optional lifecycle events.
 * Unused viewer services are deliberately absent; keep the partial-context cast here.
 */
export function poseComponentContext(context: Pick<ComponentContext, 'registry' | 'signalStore' | 'scene' | 'root' | 'events'>): ComponentContext {
  return context as unknown as ComponentContext;
}

/** PoseSignalsPlugin test double: events, tick scheduling and the current mode.
 * Reactivation tests also supply whenSceneReady. Return the original object so
 * simulationMode getters keep observing the test's live mode variable.
 */
export function posePluginContext(context: Pick<PluginContext, 'events' | 'simLoop' | 'simulationMode'>
  & Partial<Pick<PluginContext, 'whenSceneReady'>>): PluginContext {
  return context as unknown as PluginContext;
}

export const poseRef = (address: string, componentType = '') => ({ type: 'ComponentReference' as const, address, componentType });
export const poseSlots = ['X', 'Y', 'Z', 'A', 'B', 'C', 'Valid'] as const;
export function poseFixture() {
  // The viewer attaches the document root below its outer Three.js scene.
  // computeNodePath omits that outer scene, so Cell must be a child for the
  // registry paths to match the store's Cell/signal-* and Cell/owner paths.
  const scene = new Scene(), root = new Object3D();
  root.name = 'Cell'; setNodeId(root, 'cell'); scene.add(root);
  const node = (name: string, parent: Object3D = root) => {
    const n = new Object3D(); n.name = name; setNodeId(n, name); parent.add(n); return n;
  };
  const parent = node('parent'), source = node('source', parent), owner = node('owner');
  const frame = node('frame');
  const registry = new NodeRegistry(), store = new SignalStore(), events = new EventEmitter<ViewerEvents>();
  const config: Record<string, unknown> = { Active: true, Source: poseRef('#source'), Frame: 'World', Reference: null };
  for (const slot of poseSlots) {
    const type = slot === 'Valid' ? 'PLCInputBool' : 'PLCInputFloat';
    const signalNode = node(`signal-${slot}`);
    signalNode.userData.realvirtual[type] = { Value: slot === 'Valid' ? false : -999 };
    store.register(slot, `Cell/signal-${slot}`, slot === 'Valid' ? false : -999, type);
    config[slot] = poseRef(`#signal-${slot}`, type);
  }
  owner.userData.realvirtual.PoseSignals = config;
  registry.registerDocument(root);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const component = new RVPoseSignals(owner);
  applySchema(component as unknown as Record<string, unknown>, RVPoseSignals.schema, config);
  resolveComponentRefs(component as unknown as Record<string, unknown>, registry, root);
  registry.register('PoseSignals', 'Cell/owner', component);
  const context = poseComponentContext({ registry, signalStore: store, scene, root, events });
  component.init(context); component.onSceneReady();
  // Document executors clone the authored config on write, including undo/redo.
  // Always edit the current object that reapplyConfig reads, never the retired one.
  return { root, node, parent, source, owner, frame, registry, store, events, component,
    get config(): Record<string, unknown> { return owner.userData.realvirtual.PoseSignals; }, context };
}
