// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene } from 'three';
import { vi } from 'vitest';
import { BehaviorManager, type Behavior } from '../../src/core/behaviors';
import { transientGeneratedSignalRemoval } from '../../src/core/behavior-generated-signals';
import type { GeneratedSignalRemover } from '../../src/core/behavior-signal-lifecycle';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { RVViewerPlugin } from '../../src/core/rv-plugin';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { defineDataFeatures } from '../../src/features/data-features.register';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { DriveDirection } from '../../src/core/engine/rv-coordinate-utils';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { RVTransportSurface } from '../../src/core/engine/rv-transport-surface';
import { AABB } from '../../src/core/engine/rv-aabb';
import { NODE_KIND_TESTS, parseDriveName } from '../../src/core/library-component-loader';
import { StatisticsManager } from '../../src/core/material-flow/rv-statistics-manager';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';

export function payloadNode(name: string, type?: string): Object3D {
  const node = new Object3D(); node.name = name;
  node.userData.realvirtual = type ? { [type]: {} } : {};
  return node;
}

/** Each convention is exercised by a complete, independent component subtree. */
export function workingPayloadNode(name: string, type: string): Object3D {
  const root = payloadNode(name, type);
  const names = type === 'Conveyor' ? ['Transport-Z', 'Sensor']
    : type === 'Turntable' ? ['Drive-Rot-Y', 'Transport-Z', 'Sensor']
    : type === 'ChainTransferUnit' ? ['Transport-Z', 'Transport-X', 'Drive-Lin-Y', 'Sensor']
    : type === 'OverheadConveyor' ? ['Path', 'Carrier-1'] : [];
  for (const name of names) {
    const node = payloadNode(name);
    if (name === 'Path') node.userData.realvirtual.Path = {
      type: 'Path', id: `${root.uuid}-loop`, closed: true,
      segments: [{ kind: 'arc', center: [0, 0, 0], radius: 2, startAngle: 0, degrees: 360 }],
    };
    root.add(node);
  }
  return root;
}

/** Real behavior manager, registry and signal ownership; no renderer or GLB fixture. */
export function materialFlowFeatureHost(type: string) {
  const root = workingPayloadNode('UnrelatedMain', type);
  const placement = workingPayloadNode('RenamedPart', type);
  placement.userData.realvirtual.LayoutObject = { Label: 'RenamedPart' };
  root.add(placement);
  // Scene-ready viewer models have a scene parent; detached roots get an empty registry path.
  const scene = new Scene();
  scene.add(root);
  const registry = new NodeRegistry(), signalStore = new SignalStore();
  const manager = new BehaviorManager();
  const plugins = new Map<string, RVViewerPlugin>();
  const bound = vi.fn(), disposed = vi.fn();
  let documentRoot: Object3D | null = root;
  const drives: RVDrive[] = [], sensors: RVSensor[] = [], surfaces: RVTransportSurface[] = [];
  const index = (): void => {
    root.traverse(node => {
      const path = NodeRegistry.computeNodePath(node);
      registry.registerNode(path, node);
      if ((NODE_KIND_TESTS.transport(node) || NODE_KIND_TESTS.rotary(node) || node.name === 'Drive-Lin-Y')
        && !drives.some(drive => drive.node === node)) {
        const drive = new RVDrive(node);
        drive.Direction = DriveDirection[parseDriveName(node.name) ?? (node.name === 'Transport-X' ? 'LinearX' : 'LinearZ')];
        drive.TargetSpeed = 1000;
        drive.UseAcceleration = false;
        drive.initDrive();
        drives.push(drive); registry.register('Drive', path, drive);
        if (NODE_KIND_TESTS.transport(node)) {
          drive.isTransportSurface = true;
          const surface = new RVTransportSurface(node, AABB.fromNode(node));
          surface.DriveReference = drive;
          surfaces.push(surface); registry.register('TransportSurface', path, surface);
        }
      }
      if (NODE_KIND_TESTS.sensor(node) && !sensors.some(sensor => sensor.node === node)) {
        const sensor = new RVSensor(node, AABB.fromNode(node));
        sensors.push(sensor); registry.register('Sensor', path, sensor);
      }
    });
  };
  index();
  const host = Object.assign(new EventEmitter<ViewerEvents>(), {
    behaviors: manager, registry, signalStore, statisticsManager: new StatisticsManager(),
    contextMenu: new ContextMenuStore(), drives, transportManager: { sensors, surfaces, mus: [] },
    currentModelSource: { preserveAuthoringHierarchy: false }, logicRunState: 'active' as 'active' | 'gated' | 'activating',
    scene, currentModelRoot: root, currentModelUrl: 'unrelated.glb',
    whenSceneReady: () => Promise.resolve(),
    getPlugin: (id: string) => plugins.get(id),
    use: (plugin: RVViewerPlugin) => { plugins.set(plugin.id, plugin); plugin.init?.(host as unknown as RVViewer, context); },
  });
  const context = {
    events: host, nodes: registry,
    documentRoot: () => documentRoot,
    get documentUrl() { return host.currentModelUrl; },
    scene: { eachNode: (fn: (node: Object3D, path: string) => void) => registry.forEachNode((path, node) => fn(node, path)) },
    whenSceneReady: () => host.whenSceneReady(),
    registerBehavior: vi.fn((id: string, behavior: Behavior, removal: unknown) => {
      if (removal !== transientGeneratedSignalRemoval) throw new Error('Missing transient generated-signal ownership');
      return manager.register(id, { ...behavior, bind: rv => {
        behavior.bind(rv);
        bound(rv.root);
        rv.onDispose(() => disposed(rv.root));
      } }, { remover: removal as GeneratedSignalRemover });
    }),
    bindPayloadType: (node: Object3D, componentType: string) => manager.bindPayloadType(node, componentType),
    releasePayloadType: (node: Object3D, componentType: string) => manager.releasePayloadType(node, componentType),
  } as unknown as PluginContext;
  const detach = manager.attach(host, () => documentRoot, () => host.currentModelUrl);
  const viewer = host as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(host, { features });
  defineDataFeatures(features);
  return { viewer, host, context, features, manager, registry, signalStore, root, placement, plugins, bound, disposed, index,
    clear: () => { documentRoot = null; host.emit('model-cleared'); },
    reload: () => { documentRoot = root; index(); host.emit('model-loaded', { result: { root } as never }); host.emit('model-logic-activated', undefined); },
    dispose: () => { for (const plugin of plugins.values()) plugin.dispose?.(); detach(); },
  };
}
