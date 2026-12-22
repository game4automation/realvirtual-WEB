// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { RVViewerPlugin } from '../../src/core/rv-plugin';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { RVSource, registerEngineSourceForNode } from '../../src/core/engine/rv-source';
import { defineMUDataFeature } from '../../src/features/mu-data.register';
import type { MUDataPlugin } from '../../src/features/mu-data.body';
import { resetProblemsForTests } from '../../src/core/hmi/problems-store';
import { setRemoteOwnershipActive } from '../../src/core/engine/rv-slot-authority';
import { runnerFixture } from '../des/runner-fixture';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const off of cleanups.splice(0).reverse()) off(); resetProblemsForTests(); setRemoteOwnershipActive(false); });

/** Real feature loading and preparation, with a headless scene host. */
export async function muDataDESWorld(options: { bare?: boolean; headless?: boolean } = {}) {
  setRemoteOwnershipActive(false);
  const scene = new Scene(); scene.name = 'Documents';
  const add = (name: string, extras: Record<string, unknown>) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = extras;
    node.position.x = scene.children.length * 10; scene.add(node); return node;
  };
  const source = add('Source', { Source: { Interval: 1, LimitNumber: true, MaxNumberMUs: 3 } });
  const station = add('Station', { Station: { ProcessingTime: 4 } });
  const sink = add('Sink', { Sink: {} });
  const template = add('Template', { MUData: {
    Fields: [{ Name: 'Count', Type: 'Int', Default: 1, ShowOnLabel: false }],
    Data: '{"status":"ready"}',
  } });
  const geometry = new BoxGeometry(.2, .2, .2); template.add(new Mesh(geometry));
  const engine = new RVSource(source);
  engine.computeSpawnConfig({ AutomaticGeneration: true, Interval: 1, LimitNumber: true, MaxNumberMUs: 3 });
  engine.spawnParent = scene;
  if (!options.bare) engine.setTemplate(template);
  registerEngineSourceForNode(source, engine);
  const f = runnerFixture(scene);
  const part = (node: Object3D) => f.components.find(component => component.node === node)!;
  part(source).nextComponents = [part(station)]; part(station).previousComponents = [part(source)];
  part(station).nextComponents = [part(sink)]; part(sink).previousComponents = [part(station)];
  const plugins = new Map<string, RVViewerPlugin>();
  const nodes = new Map<string, Object3D>();
  f.host.desAddresses.forEachNode((_path, node) => { nodes.set(f.host.desAddresses.getAddressForNode(node), node); });
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    scene, signalStore: f.signalStore, transportManager: null, documentOpenId: 1,
    getPlugin: (id: string) => plugins.get(id),
    registry: { ...f.host.desAddresses,
      resolveRefInOccurrence: (_occurrence: string, value: { address: string }) => {
        const node = nodes.get(value.address); return node ? { status: 'resolved', node } : { status: 'missing' };
      },
    },
    use(plugin: RVViewerPlugin) {
      plugins.set(plugin.id, plugin);
      const context = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin(plugin.id);
      Object.defineProperty(context, 'overlay', { value: { release() {}, markDirty() {} } });
      plugin.init?.(viewer as unknown as RVViewer, context);
    },
  });
  const features = new FeatureLoader(viewer as unknown as RVViewer); Object.assign(viewer, { features });
  defineMUDataFeature(features);
  const topology = { root: scene, host: f.host, runHooks: features.runHooks };
  const kernel = new SimulationKernel({
    continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }), topology,
    desRunnerFactory: () => f.runner,
  });
  Object.defineProperty(viewer, 'simulationKernel', { value: kernel });
  Object.assign(f.host, { getPlugin: viewer.getPlugin, emit: viewer.emit.bind(viewer), on: viewer.on.bind(viewer) });
  const context = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin('data-user');
  await features.ensureForComponentTypes(['MUData']);
  await features.preloadAll();
  const plugin = plugins.get('mu-data-runtime') as MUDataPlugin;
  if (options.headless !== false) f.runner.setSubMode('fastforward');
  const switchTo = (mode: 'continuous' | 'des') => {
    kernel.setMode(mode);
    if (kernel.mode !== mode) throw new Error(`Failed mode switch to ${mode}`);
    viewer.emit('simulation-mode-changed', { mode });
  };
  cleanups.push(() => {
    context.muData?.releaseDeclarations(); kernel.dispose(); plugin.dispose(); engine.dispose(); geometry.dispose();
  });
  return { ...f, viewer: viewer as unknown as RVViewer, features, kernel, context, plugin, template, scene, nodes,
    store: plugin.handle.store, switchTo,
    snapshot: () => f.runner.fullSnapshot() as DESSnapshotV4,
    restore: (snapshot: DESSnapshotV4) => f.runner.restoreFull(snapshot),
    advance: (time: number) => f.manager.processUpTo(time, 10000),
    start: () => switchTo('des'),
  };
}

export function documentState(snapshot: DESSnapshotV4) {
  const part = snapshot.parts.find(p => p.key === 'mu.data');
  if (!part) throw new Error('Missing mu.data participant');
  return part.state as unknown as {
    docs: Array<{ id: number; generation: number; muRef: { id: number; gen: number }; template: string | null; canonical: string; fields: unknown[] }>;
    declared: unknown[];
    order: Array<{ id: number; generation: number; muRef: { id: number; gen: number } }>;
    bare: Array<{ id: number; generation: number; muRef: { id: number; gen: number } }>;
  };
}
