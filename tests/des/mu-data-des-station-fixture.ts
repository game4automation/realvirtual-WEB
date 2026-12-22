// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import '../../src/behaviors/Conveyor';
import '../../src/behaviors/ChainTransfer';
import '../../src/behaviors/Turntable';
import '../../src/features/mu-data-des';
import { afterEach, expect } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene, Vector3 } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { RVViewerPlugin } from '../../src/core/rv-plugin';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { setComponentInstance, type ComponentContext } from '../../src/core/engine/rv-component-registry';
import { RVBarcodeReader } from '../../src/core/engine/rv-barcode-reader';
import { RVMUDataWriter } from '../../src/core/engine/rv-mu-data-writer';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { AABB } from '../../src/core/engine/rv-aabb';
import { resetProblemsForTests } from '../../src/core/hmi/problems-store';
import { setRemoteOwnershipActive } from '../../src/core/engine/rv-slot-authority';
import { defineMUDataFeature } from '../../src/features/mu-data.register';
import { setMUDataDESStationsForTests, type MUDataPlugin } from '../../src/features/mu-data.body';
import { defineMaterialFlow } from '../../src/core/material-flow/define-material-flow';
import { registerMaterialFlow } from '../../src/core/material-flow/registry';
import { registerAction } from '../../src/plugins/des/rv-des-named-actions';
import { PathTransport } from '../../src/plugins/des/material-flow/PathTransport';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { getDefaultPathNetwork } from '../../src/core/engine/rv-path-network';
import { runnerFixture } from './runner-fixture';
import type { Snapshottable } from '../../src/core/sdk/rv-snapshot-contract-types';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  setMUDataDESStationsForTests(false); resetProblemsForTests(); setRemoteOwnershipActive(false);
});
const actions = new WeakMap<object, Map<number, () => void>>();
let actionSeq = 0;
const action = registerAction('Test.MUDataStation', ctx => {
  const callbacks = actions.get(ctx.manager), id = ctx.data as number;
  const callback = callbacks?.get(id); callbacks?.delete(id); callback?.();
}, 'non-persistent');

/** Real lazy feature, run preparation and MFA notifications; only the renderer is absent. */
export async function stationWorld(options: { enabled?: boolean; kind?: string; props?: Record<string, unknown>; secondKind?: string; secondProcessingTime?: number; rngVersion?: 1 | 2;
  documents?: boolean; sink?: boolean; processingTime?: number; thirdProcessingTime?: number } = {}) {
  setRemoteOwnershipActive(false); setMUDataDESStationsForTests(options.enabled !== false);
  const scene = new Scene(); scene.name = 'Cell';
  const node = new Object3D(); node.name = 'Subject'; scene.add(node);
  node.userData.realvirtual = { [options.kind ?? 'Station']: { ProcessingTime: options.processingTime ?? 1e12, MaxCapacity: 10, ...options.props } };
  const other = new Object3D(); other.name = 'Other'; scene.add(other);
  other.userData.realvirtual = { [options.secondKind ?? 'Station']: { ProcessingTime: options.secondProcessingTime ?? 1e12, MaxCapacity: 10 } };
  const thirdNode = options.thirdProcessingTime === undefined ? undefined : new Object3D();
  if (thirdNode) {
    thirdNode.name = 'Third'; thirdNode.userData.realvirtual = { Station: { ProcessingTime: options.thirdProcessingTime, MaxCapacity: 1 } };
    scene.add(thirdNode);
  }
  const unattached = new Object3D(); unattached.name = 'Unattached'; scene.add(unattached);
  registerMaterialFlow(defineMaterialFlow({ type: 'MUDataNoArrival', kind: 'station', schema: {},
    continuous: {}, des: { arrivalAt: 'none' } }));
  const none = new Object3D(); none.name = 'NoArrival'; none.userData.realvirtual = { MUDataNoArrival: {} }; scene.add(none);
  if (options.sink) {
    const sinkNode = new Object3D(); sinkNode.name = 'Sink'; sinkNode.userData.realvirtual = { Sink: {} }; scene.add(sinkNode);
  }
  const geometry = new BoxGeometry(1, .1, 1);
  if (['Conveyor', 'ChainTransferUnit', 'Turntable'].includes(options.kind ?? '')) {
    const belt = new Mesh(geometry); belt.name = 'Transport-X'; node.add(belt);
    const sensor = new Object3D(); sensor.name = 'Sensor'; node.add(sensor);
    if (options.kind === 'ChainTransferUnit') {
      const cross = new Mesh(geometry); cross.name = 'Transport-Z'; node.add(cross);
      const drive = new Object3D(); drive.name = 'Drive-Lin-Y'; node.add(drive);
    }
    if (options.kind === 'Turntable') { const drive = new Object3D(); drive.name = 'Drive-Rot-Y'; node.add(drive); }
    other.position.z = 1;
    for (const [owner, name, z] of [[node, 'Snap-ZN-convroll', -.5], [node, 'Snap-ZP-convroll', .5],
      [other, 'Snap-ZN-convroll', -.5]] as const) {
      const snap = new Object3D(); snap.name = name; snap.position.z = z; owner.add(snap);
    }
  }
  if (options.kind === 'PathTransport') {
    registerMaterialFlow(PathTransport as unknown as MaterialFlowDefinition);
    const path = new Object3D(); path.name = 'Path';
    path.userData.realvirtual = { Path: { type: 'Path', id: 'MUDataTestPath',
      segments: [{ kind: 'line', from: [0, 0, 0], to: [0, 0, 1] }] } };
    node.add(path);
    cleanups.push(() => getDefaultPathNetwork().clear());
  }
  const f = runnerFixture(scene);
  f.manager.reset(); f.manager.setRngVersion(options.rngVersion ?? 2);
  f.runner.setEndTime(Infinity);
  const registry = new NodeRegistry(), reapply = new SignalReapplyRegistry();
  f.host.desAddresses.forEachNode((path, item) => registry.registerNode(path, item));
  const nodes = new Map<string, Object3D>();
  f.host.desAddresses.forEachNode((path, item) => nodes.set(path, item));
  const plugins = new Map<string, RVViewerPlugin>();
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    scene, signalStore: f.signalStore, transportManager: null, documentOpenId: 1,
    registry: { ...f.host.desAddresses, getPathForNode: registry.getPathForNode.bind(registry),
      resolveRefInOccurrence: (_scope: string, ref: { address: string }) => {
        const found = nodes.get(ref.address); return found ? { status: 'resolved', node: found } : { status: 'missing' };
      } },
    getPlugin: (id: string) => plugins.get(id),
    use(plugin: RVViewerPlugin) {
      plugins.set(plugin.id, plugin);
      const context = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin(plugin.id);
      Object.defineProperty(context, 'overlay', { value: { release() {}, markDirty() {} } });
      plugin.init?.(viewer as unknown as RVViewer, context);
    },
  });
  const features = new FeatureLoader(viewer as unknown as RVViewer); Object.assign(viewer, { features });
  defineMUDataFeature(features);
  const kernel = new SimulationKernel({
    continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
    topology: { root: scene, host: f.host, runHooks: features.runHooks }, desRunnerFactory: () => f.runner,
  });
  Object.defineProperty(viewer, 'simulationKernel', { value: kernel });
  Object.assign(f.host, { getPlugin: viewer.getPlugin, emit: viewer.emit.bind(viewer), on: viewer.on.bind(viewer) });
  await features.ensureForComponentTypes(['MUData']); await features.preloadAll();
  const plugin = plugins.get('mu-data-runtime') as MUDataPlugin;
  const testContext = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin('station-test');
  const context = { registry, reapply, signalStore: f.signalStore, events: viewer, scene, root: scene } as unknown as ComponentContext;
  const subject = f.components.find(c => c.node === node)!, second = f.components.find(c => c.node === other)!;
  const third = f.components.find(c => c.node === thirdNode);
  const sink = f.components.find(c => c.node.name === 'Sink');
  if (sink) { subject.nextComponents = [sink]; sink.previousComponents = [subject]; }
  if (options.documents) expect(testContext.muData!.declareField('value', 'Int', 0)).toBe(true);
  const callbacks = new Map<number, () => void>(); actions.set(f.manager, callbacks);
  const at = (t: number, callback: () => void) => {
    const id = ++actionSeq; callbacks.set(id, callback);
    f.manager.scheduleEventByIndex(t, action, -1, -1, 0, id);
  };
  const flush = (t = f.manager.currentTime) => f.manager.processUpTo(t, 10000);
  const snapshot = () => {
    const saved = f.runner.fullSnapshot();
    // Exercise the real provider graph with the encoded incoming frame, without committing or replaying anything.
    const frame = (f.runner as unknown as { _snapshotParticipants(raw: typeof saved, restoring: boolean): {
      registry: { order(): Snapshottable[] };
    } })._snapshotParticipants(saved, true);
    const parts = new Map(saved.parts.map(part => [part.key, part.state]));
    for (const participant of frame.registry.order()) expect(participant.validate(parts.get(participant.key)!)).toEqual([]);
    return saved;
  };
  function reader(config: Partial<RVBarcodeReader> = {}, ownerNode = node) {
    const instance = new RVBarcodeReader(ownerNode);
    Object.assign(instance, { Field: 'value', ReadTime: 0, TriggerOnEnter: true }, config);
    setComponentInstance(ownerNode, instance); instance.init(context); return instance;
  }
  function writer(config: Partial<RVMUDataWriter> = {}, ownerNode = node) {
    const instance = new RVMUDataWriter(ownerNode);
    Object.assign(instance, { Field: 'value', Source: 'Constant', Constant: '9', TriggerOnEnter: true }, config);
    setComponentInstance(ownerNode, instance); instance.init(context); return instance;
  }
  const sensors: RVSensor[] = [];
  function sensor(ownerNode: Object3D) {
    const instance = new RVSensor(ownerNode, AABB.fromHalfSize(ownerNode, new Vector3(.5, .5, .5)));
    registry.register('Sensor', registry.getPathForNode(ownerNode)!, instance); sensors.push(instance); return instance;
  }
  const signal = (name: string, value: boolean | number | string, type: string) => {
    const address = `#Signal-${name}`; f.signalStore.register(name, address, value, type); return address;
  };
  cleanups.push(() => { callbacks.clear(); kernel.dispose(); plugin.dispose(); for (const item of sensors) item.dispose(); geometry.dispose(); });
  return { ...f, scene, node, other, thirdNode, third, unattached, none, viewer, plugin, kernel, registry, reapply, subject, second,
    reader, writer, sensor, signal, at, flush, snapshot, sink, own: (off: () => void) => cleanups.push(off), store: plugin.handle.store,
    registerPreparation: testContext.registerRunPreparation.bind(testContext),
    start() {
      kernel.setMode('des'); expect(kernel.mode).toBe('des');
      viewer.emit('simulation-mode-changed', { mode: 'des' });
      // An explicit pass establishes trigger baselines before the test creates material or signals.
      f.runner.simEvents.wake('mu.data'); flush();
    },
    mu(value = 3) {
      const mu = f.runner.createMU();
      if (options.documents) expect(plugin.handle.store.set(mu.id, 'value', value, 'station-test', mu.generation)).toBe(true);
      else plugin.handle.store.initialize(mu.id, { Fields: [{ Name: 'value', Type: 'Int', Default: value, ShowOnLabel: false }] });
      return mu;
    },
  };
}

const missing = Symbol('missing JSON field');
type Difference = { path: string; actual: unknown; expected: unknown };
function firstDifference(actual: unknown, expected: unknown, path = ''): Difference | undefined {
  if (Object.is(actual, expected)) return;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
      const a = i < actual.length ? actual[i] : missing, b = i < expected.length ? expected[i] : missing;
      const label = path === 'parts' && a !== null && b !== null && typeof a === 'object' && typeof b === 'object'
        && 'key' in a && 'key' in b && typeof a.key === 'string' && a.key === b.key ? `key=${a.key}` : i;
      const difference = firstDifference(a, b, `${path}[${label}]`);
      if (difference) return difference;
    }
    return;
  }
  if (actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object'
    && !Array.isArray(actual) && !Array.isArray(expected)) {
    const a = actual as Record<string, unknown>, b = expected as Record<string, unknown>;
    // Key order is checked by the final byte assertion, separately from structural differences.
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const difference = firstDifference(Object.hasOwn(a, key) ? a[key] : missing,
        Object.hasOwn(b, key) ? b[key] : missing, path ? `${path}.${key}` : key);
      if (difference) return difference;
    }
    return;
  }
  return { path: path || '<root>', actual, expected };
}
function shortValue(value: unknown): string {
  const text = value === missing ? '<missing>' : JSON.stringify(value) ?? String(value);
  return text.length <= 300 ? text : `${text.slice(0, 297)}...`;
}
export function equalBytes(actual: string, expected: string, context = 'snapshot'): void {
  let diagnostic = `${context}: actual.length=${actual.length}, expected.length=${expected.length}`;
  if (actual !== expected) {
    let difference: Difference | undefined;
    try { difference = firstDifference(JSON.parse(actual), JSON.parse(expected)); }
    catch (error) { diagnostic += `; JSON parse failed: ${String(error)}`; }
    if (difference) diagnostic += `; first difference: ${difference.path}; actual=${shortValue(difference.actual)}; expected=${shortValue(difference.expected)}`;
    else {
      let index = 0;
      while (index < Math.min(actual.length, expected.length) && actual[index] === expected[index]) index++;
      const start = Math.max(0, index - 60);
      diagnostic += `; first differing character=${index}; context starts at ${start}; actual=${JSON.stringify(actual.slice(start, start + 120))}; expected=${JSON.stringify(expected.slice(start, start + 120))}`;
    }
  }
  expect(actual, diagnostic).toBe(expected);
}
