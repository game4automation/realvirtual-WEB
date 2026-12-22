// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../src/interfaces/base-industrial-interface';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Vector3, PerspectiveCamera } from 'three';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { defineMUDataFeature, MU_DATA_FEATURE } from '../src/features/mu-data.register';
import { emitLogicalSpawn, emitLogicalConsume, emitSimReset, type LogicalMU } from '../src/core/engine/rv-mu-lifecycle-hooks';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { muNode } from './_mu-preplaced-fixture';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import type { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import type { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import type { RVSensor } from '../src/core/engine/rv-sensor';
import { slotCommand, slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import { RVLogicEngine } from '../src/core/engine/rv-logic-engine';
import { RVDelay, RVSerialContainer, RVSetSignalBool } from '../src/core/engine/rv-logic-step';
import { TickStage } from '../src/core/rv-tick-stages';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSessionOverlayCommandsRegistered } from '../src/core/hmi/session-overlay-commands';
import { isOverlayVisible, setOverlayVisible, resolveStoredHidden, getOverlaySnapshot } from '../src/core/overlay-visibility-store';
import { TransportFacadeImpl } from '../src/core/facades/transport-facade';

const cleanups: Array<() => void> = [];
let viewerHandle: TestViewerHandle | null = null;
afterEach(() => {
  for (const off of cleanups.splice(0)) off();
  viewerHandle?.dispose(); viewerHandle = null;
  resetProblemsForTests();
});

function template(): Object3D {
  const node = new Object3D();
  node.userData.realvirtual = { MUData: { Fields: [
    { Name: 'Code', Type: 'Text', Default: 'initial', ShowOnLabel: true },
  ] } };
  return node;
}

function logicalMU(id: number): LogicalMU {
  return { id, node: new Object3D(), isInstanced: false, logicalLifecycleEnded: false };
}

async function runtime(mode: 'continuous' | 'des' = 'continuous', runId: string | null = null) {
  const { MUDataPlugin } = await import('../src/features/mu-data.body');
  const events = new EventEmitter<ViewerEvents>();
  const manager = new RVTransportManager(events);
  const state = { simulationMode: mode, activeSimulationRunId: runId };
  const ctx = {
    events,
    get simulationMode() { return state.simulationMode; },
    get activeSimulationRunId() { return state.activeSimulationRunId; },
  } as PluginContext;
  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, ctx);
  cleanups.push(() => plugin.dispose());
  return { plugin, events, manager, state, store: plugin.handle.store };
}

const unsupported = () => getProblems().filter(p => p.code === 'mu-data-des-stations-unsupported');

async function trackingViewer() {
  viewerHandle = await createTestViewer('webgl', { desRunner: false });
  const viewer = viewerHandle.viewer;
  viewer.loop.stop();
  const plant = new Group(); plant.name = 'Tracking';
  const part = muNode('Part', [0.1, 0.1, 0.1]);
  part.userData.realvirtual.MUData = { Fields: [
    ...template().userData.realvirtual.MUData.Fields,
    { Name: 'Variant', Type: 'Int', Default: 3, ShowOnLabel: false },
    { Name: 'Weight', Type: 'Float', Default: 2.5, ShowOnLabel: false },
    { Name: 'Accepted', Type: 'Bool', Default: true, ShowOnLabel: false },
  ] };
  const detector = new Object3D(); detector.name = 'Detector';
  detector.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: {
    center: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 },
  } };
  const sensorRef = { type: 'ComponentReference', path: 'Tracking/Detector', componentType: 'Sensor' };
  const writerNode = new Object3D(); writerNode.name = 'Writer';
  writerNode.userData.realvirtual = { MUDataWriter: {
    Sensor: sensorRef, Field: 'Code', Source: 'Pattern', CounterStart: 7, TriggerOnEnter: false,
  } };
  const readerNode = new Object3D(); readerNode.name = 'Reader';
  readerNode.userData.realvirtual = { BarcodeReader: {
    Sensor: sensorRef, Field: 'Variant', ReadTime: 0.2, TriggerOnEnter: false,
  } };
  plant.add(part, detector, writerNode, readerNode);
  await viewer.loadModel('tracking-regression.glb', { data: await objectToGlb(plant) });
  const { getMUDataHandle } = await import('../src/features/mu-data.body');
  const store = getMUDataHandle(viewer)!.store;
  const writer = viewer.registry!.getByPath<RVMUDataWriter>('MUDataWriter', 'Tracking/Writer')!;
  const reader = viewer.registry!.getByPath<RVBarcodeReader>('BarcodeReader', 'Tracking/Reader')!;
  const sensor = viewer.registry!.getByPath<RVSensor>('Sensor', 'Tracking/Detector')!;
  const mu = viewer.transportManager!.preplacedMUs[0];
  sensor.checkOverlap([mu]);
  const pulse = (station: RVMUDataWriter | RVBarcodeReader) => {
    slotCommand(station, 'Trigger', false); slotCommand(station, 'Trigger', true);
  };
  return { viewer, store, writer, reader, sensor, mu, pulse };
}

describe('MU data on-demand feature (plan-2328 phase 0c)', () => {
  it('passes the live viewer simulation clock through PluginContext to the SimTime writer', async () => {
    const h = await trackingViewer();
    let now = 12.75;
    const clock = vi.spyOn(h.viewer, 'simTime', 'get').mockImplementation(() => now);
    cleanups.push(() => clock.mockRestore());
    h.writer.Field = 'timing.seconds'; h.writer.Source = 'SimTime'; h.writer.reapplyConfig();
    h.pulse(h.writer);
    expect(h.store.get(h.mu.id, ['timing', 'seconds'])).toBe(12.75);
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(true);
    now = 28.5; h.viewer.emit('simulation-tick-start', undefined); h.pulse(h.writer);
    expect(h.store.get(h.mu.id, ['timing', 'seconds'])).toBe(28.5);
    now = 0; h.viewer.emit('simulation-tick-start', undefined); h.pulse(h.writer);
    expect(h.store.get(h.mu.id, ['timing', 'seconds'])).toBe(0);
    expect(getProblems().filter(p => p.code === 'mu-data-invalid-source')).toEqual([]);
  });

  it('binds late runtime declarations to transport membership for template-free logical spawns', async () => {
    const { MUDataPlugin } = await import('../src/features/mu-data.body');
    const events = new EventEmitter<ViewerEvents>(), manager = new RVTransportManager(events);
    const plugin = new MUDataPlugin();
    plugin.init({} as RVViewer, { events, simulationMode: 'continuous',
      transport: new TransportFacadeImpl(manager, null), overlay: { release() {} },
    } as unknown as PluginContext);
    cleanups.push(() => plugin.dispose());
    const mu = new RVMovingUnit(new Object3D(), '', new Vector3(.1, .1, .1));
    cleanups.push(() => mu.dispose());
    manager.registerPreplaced(mu, new Object3D());
    const store = plugin.handle.store;
    expect(store.size).toBe(0);
    const changes: number[] = [];
    store.onDocumentChange(event => changes.push(event.id));
    expect(store.declareField('Code', 'Text', 'late', 'owner')).toBe(true);
    expect(store.get(mu.id, 'Code')).toBe('late');
    expect(changes).toEqual([mu.id]);
  });

  it('defaults labels off, uses view.overlay, and shows only selected/hovered data while off, skipping unset fields', async () => {
    expect(resolveStoredHidden(null)).toContain('mu-data-labels');
    const previous = isOverlayVisible('mu-data-labels');
    cleanups.push(() => setOverlayVisible('mu-data-labels', previous));
    setOverlayVisible('mu-data-labels', false);
    localStorage.setItem('rv-show-mu-data-labels', 'true'); // Obsolete preference is ignored.
    cleanups.push(() => localStorage.removeItem('rv-show-mu-data-labels'));
    const events = new EventEmitter<ViewerEvents>();
    const root = new Group(), overlay = new Group(), camera = new PerspectiveCamera();
    camera.position.set(0, 0, 2);
    const transport = { forEachMU: (visit: (mu: RVMovingUnit) => void) => mus.forEach(visit) };
    const { MUDataPlugin } = await import('../src/features/mu-data.body');
    const plugin = new MUDataPlugin();
    const viewer = { markRenderDirty() {}, modes: { activeMode: 'hmi' } } as unknown as RVViewer;
    plugin.init(viewer, { events, simulationMode: 'continuous', transport,
      overlay: { scene: overlay, camera: () => camera, markDirty() {}, release() {} },
    } as unknown as PluginContext);
    cleanups.push(() => plugin.dispose());
    const mus = Array.from({ length: 3 }, () => new RVMovingUnit(new Object3D(), '', new Vector3(.05, .05, .05)));
    mus.forEach(mu => root.add(mu.node));
    cleanups.push(() => mus.forEach(mu => mu.dispose()));
    const child = new Object3D(); mus[0].node.add(child);
    for (const [i, mu] of mus.entries()) plugin.handle.store.initialize(mu.id, { Fields: [
      { Name: 'Code', Type: 'Int', Default: i === 2 ? null : i, ShowOnLabel: true },
      { Name: 'Pending', Type: 'Bool', ShowOnLabel: true },
    ] });
    expect(getOverlaySnapshot().present.some(c => c.id === 'mu-data-labels')).toBe(false); // no label template yet
    const { RVMUData } = await import('../src/core/engine/rv-mu-data');
    const template = new RVMUData(new Object3D());
    template.Fields = [{ Name: 'Code', Type: 'Int', ShowOnLabel: true }];
    template.init({ registry: {} } as never);
    cleanups.push(() => template.dispose());
    expect(getOverlaySnapshot().present.some(c => c.id === 'mu-data-labels')).toBe(true);
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(0);
    const commands = new CommandRegistry(); ensureSessionOverlayCommandsRegistered(commands);
    const toggle = async (visible: boolean) => {
      expect(await commands.execute('view.overlay', { category: 'mu-data-labels', visible }, { viewer, origin: 'mcp' }))
        .toMatchObject({ ok: true, value: { category: 'mu-data-labels', visible } });
      plugin.onBeforeFrame();
    };
    await toggle(true); expect(overlay.children).toHaveLength(2); // All-unset MU has no label.
    // One rendered row (12 + 24 CSS px), so Pending is omitted even on set MUs.
    for (const label of overlay.children) {
      expect(((label as import('three').Sprite).material.map!.image as HTMLCanvasElement).height).toBe(36 * 2);
    }
    await toggle(false); expect(overlay.children).toHaveLength(0);
    events.emit('selection-changed', { nodes: [child], primaryNode: child, selectedPaths: [], primaryPath: null });
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(1);
    const selected = overlay.children[0].position.clone();
    mus[1].node.position.x = 1; root.updateMatrixWorld(true);
    events.emit('object-hover', { node: mus[1].node } as ViewerEvents['object-hover']);
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(2);
    events.emit('selection-changed', { nodes: [], primaryNode: null, selectedPaths: [], primaryPath: null });
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(1);
    expect(overlay.children[0].position.equals(selected)).toBe(false);
    events.emit('object-hover', null);
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(0);
    events.emit('object-hover', { node: mus[2].node } as ViewerEvents['object-hover']);
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(0);
    plugin.handle.store.set(mus[2].id, 'Code', 5, 'writer');
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(1);
    events.emit('object-unhover', { node: mus[2].node, nodeType: 'MU' });
    plugin.onBeforeFrame(); expect(overlay.children).toHaveLength(0);
  });

  it('isolates spawns, consume, reset and plugin teardown between two engines', async () => {
    const a = await runtime(), b = await runtime();
    const partA = new RVMovingUnit(template(), '', new Vector3(.05, .05, .05));
    const partB = new RVMovingUnit(template(), '', new Vector3(.05, .05, .05));
    partA.preplaced = true; partB.preplaced = true;
    const rootA = new Group(), rootB = new Group();
    rootA.add(partA.node); rootB.add(partB.node);
    try {
      a.manager.registerPreplaced(partA, rootA);
      expect(a.store.get(partA.id, 'Code')).toBe('initial');
      expect(b.store.size).toBe(0);
      b.manager.registerPreplaced(partB, rootB);
      expect(b.store.get(partB.id, 'Code')).toBe('initial');
      expect(a.store.get(partB.id, 'Code')).toBeUndefined();
      expect(b.store.get(partA.id, 'Code')).toBeUndefined();
      a.store.set(partA.id, 'Code', 'a-edited', 'test');
      b.store.set(partB.id, 'Code', 'b-edited', 'test');
      a.manager.reset();
      expect(a.store.get(partA.id, 'Code')).toBe('initial');
      expect(b.store.get(partB.id, 'Code')).toBe('b-edited');
      expect(b.store.size).toBe(1);
      a.store.set(partA.id, 'Code', 'a-restored', 'test');
      b.manager.reset();
      expect(b.store.get(partB.id, 'Code')).toBe('initial');
      expect(a.store.get(partA.id, 'Code')).toBe('a-restored');
      b.manager.activatePreplaced(); b.manager.removeMU(partB, false);
      expect(b.store.size).toBe(0);
      expect(a.store.get(partA.id, 'Code')).toBe('a-restored');
      b.plugin.dispose();
      a.manager.reset();
      expect(a.store.get(partA.id, 'Code')).toBe('initial');
      expect(b.store.size).toBe(0);
    } finally {
      a.plugin.dispose(); b.plugin.dispose();
      a.manager.reset(true); b.manager.reset(true);
    }
  });

  it('reinitializes preplaced data and station state across a real kernel continuous -> des -> continuous switch', async () => {
    const h = await trackingViewer();
    const kernel = h.viewer.simulationKernel!;
    const transport = h.viewer.transportManager!;
    // An injected executor keeps this public-core integration independent of
    // private DES code. Mode commits and outgoing resets use the real kernel.
    kernel.registerDesRunnerFactory(() => ({
      mode: 'des', muCount: 0, start() {}, tick() {},
      clearMUs() { transport.reset(); }, reset() { transport.reset(); }, dispose() {},
    }));
    h.pulse(h.writer); h.pulse(h.writer);
    expect(h.store.get(h.mu.id, 'Code')).toBe('SN-8');
    for (const field of ['Variant', 'Weight', 'Accepted']) {
      h.reader.Field = field; h.reader.reapplyConfig(); h.pulse(h.reader); h.reader.update(0.2);
    }
    expect(slotFeedbackValue(h.reader, 'DataInt')).toBe(3);
    expect(slotFeedbackValue(h.reader, 'DataFloat')).toBe(2.5);
    expect(slotFeedbackValue(h.reader, 'DataBool')).toBe(true);
    h.pulse(h.reader); // A read is still in flight when switching away.
    expect(slotFeedbackValue(h.reader, 'Busy')).toBe(true);
    const expectZeroOutputs = () => {
      for (const slot of ['Busy', 'ReadOK', 'NoRead', 'DataBool']) expect(slotFeedbackValue(h.reader, slot)).toBe(false);
      for (const slot of ['DataInt', 'DataFloat', 'ReadCount']) expect(slotFeedbackValue(h.reader, slot)).toBe(0);
      expect(slotFeedbackValue(h.writer, 'Written')).toBe(false);
    };
    kernel.setMode('des');
    expect(kernel.mode).toBe('des');
    expect(h.store.size).toBe(0); expectZeroOutputs();
    h.pulse(h.writer); h.pulse(h.reader); h.reader.update(1);
    expect(h.store.size).toBe(0); expectZeroOutputs();
    const initializationStates: Array<{ writerActive: boolean; readerActive: boolean }> = [];
    cleanups.push(h.store.onMembershipChange(id => {
      if (kernel.mode !== 'continuous' || id !== h.mu.id || !h.store.fields(id).length) return;
      initializationStates.push({ writerActive: h.writer.active, readerActive: h.reader.active });
      // Feedback during initialization must not consume CounterStart or start a read.
      h.sensor.checkOverlap([h.mu]); h.pulse(h.writer); h.pulse(h.reader);
    }));
    kernel.setMode('continuous');
    expect(kernel.mode).toBe('continuous');
    expect(initializationStates).toEqual([{ writerActive: false, readerActive: false }]);
    expect(h.store.get(h.mu.id, 'Code')).toBe('initial');
    expect(h.store.get(h.mu.id, 'Variant')).toBe(3);
    expectZeroOutputs();
    expect(h.writer.active).toBe(true); expect(h.reader.active).toBe(true);
    h.reader.update(1); expectZeroOutputs(); // The old read was aborted to Idle.
    h.pulse(h.writer);
    expect(h.store.get(h.mu.id, 'Code')).toBe('SN-7');
    h.pulse(h.reader); h.reader.update(0.1);
    expect(slotFeedbackValue(h.reader, 'Busy')).toBe(true);
    h.reader.update(0.1);
    expect(slotFeedbackValue(h.reader, 'ReadCount')).toBe(1);
    expect(slotFeedbackValue(h.reader, 'ReadOK')).toBe(true);
  }, 60_000);

  it.each(['LogicStep', 'early PRE hook'] as const)('retains Written through POST for a trigger from %s', async producer => {
    const h = await trackingViewer();
    const signalStore = h.viewer.signalStore!;
    const trigger = 'Tracking/TestTrigger', written = 'Tracking/TestWritten';
    signalStore.register('TestTrigger', trigger, false, 'PLCOutputBool');
    signalStore.register('TestWritten', written, false, 'PLCInputBool');
    h.writer.Trigger = trigger; h.writer.Written = written; h.writer.reapplyConfig();
    // Seed the previous pulse as well: the tick must clear it before producing the next one.
    signalStore.setByPath(trigger, true); signalStore.setByPath(trigger, false);
    expect(h.store.get(h.mu.id, 'Code')).toBe('SN-7');
    expect(signalStore.getBoolByPath(written)).toBe(true);
    if (producer === 'LogicStep') {
      const engine = new RVLogicEngine();
      engine.roots.push(new RVSerialContainer([
        new RVDelay(0.01), new RVSetSignalBool(trigger, true, signalStore), new RVDelay(10),
      ], false));
      const previous = h.viewer.logicEngine;
      h.viewer.logicEngine = engine;
      cleanups.push(() => { engine.reset(); h.viewer.logicEngine = previous; });
      engine.start();
    } else {
      let fired = false;
      h.viewer.use({ id: 'mu-data-early-trigger-test', order: -1000, onFixedUpdatePre() {
        if (!fired) { fired = true; signalStore.setByPath(trigger, true); }
      } }, 'core');
    }
    const postValues: boolean[] = [];
    const directPostValues: Array<SignalValue | undefined> = [];
    cleanups.push(h.viewer._simLoop.onTick(TickStage.POST, () => {
      postValues.push(signalStore.getBoolByPath(written));
      directPostValues.push(slotFeedbackValue(h.writer, 'Written'));
    }));
    h.viewer._tickOnce(0.02);
    expect(h.store.get(h.mu.id, 'Code')).toBe('SN-8');
    expect(postValues).toEqual([true]);
    h.viewer._tickOnce(0.02);
    expect(postValues).toEqual([true, false]);
    expect(directPostValues).toEqual(postValues);
  }, 60_000);

  it('loads no body without MUData, then activates before the first preplaced MU and survives reset/reload', async () => {
    viewerHandle = await createTestViewer('webgl', { desRunner: false });
    const viewer = viewerHandle.viewer;
    const plain = new Group(); plain.name = 'Plain';
    plain.add(muNode('Part', [0.1, 0.1, 0.1]));
    await viewer.loadModel('plain.glb', { data: await objectToGlb(plain) });
    expect(viewer.features.isDeclared(MU_DATA_FEATURE)).toBe(true);
    expect(viewer.features.isActive(MU_DATA_FEATURE)).toBe(false);
    expect(viewer.getPlugin('mu-data-runtime')).toBeUndefined();

    const plant = new Group(); plant.name = 'Tracking';
    const node = muNode('Part', [0.1, 0.1, 0.1]);
    node.userData.realvirtual.MUData = template().userData.realvirtual.MUData;
    plant.add(node);
    await viewer.loadModel('tracking.glb', { data: await objectToGlb(plant) });
    expect(viewer.features.isActive(MU_DATA_FEATURE)).toBe(true);
    const { getMUDataHandle } = await import('../src/features/mu-data.body');
    const handle = getMUDataHandle(viewer)!;
    const mu = viewer.transportManager!.preplacedMUs[0];
    expect(handle.store.get(mu.id, 'Code')).toBe('initial');
    handle.store.set(mu.id, 'Code', 'changed', 'test');
    viewer.resetSimulation();
    expect(handle.store.get(mu.id, 'Code')).toBe('initial');
    const plugin = viewer.getPlugin('mu-data-runtime');
    await viewer.features.ensureForComponentTypes(['MUData']);
    expect(viewer.getPlugin('mu-data-runtime')).toBe(plugin);
    const conflicting = muNode('OtherPart', [0.1, 0.1, 0.1], [1, 0, 0]);
    conflicting.userData.realvirtual.MUData = { Fields: [
      { Name: 'Code', Type: 'Int', Default: 0, ShowOnLabel: true },
    ] };
    plant.add(conflicting);
    await viewer.loadModel('conflict.glb', { data: await objectToGlb(plant) });
    expect(getProblems().filter(p => p.code === 'mu-data-field-type-conflict')).toHaveLength(1);
    await viewer.loadModel('plain.glb', { data: await objectToGlb(plain) });
    expect(handle.store.size).toBe(0);
    expect(getProblems().filter(p => p.code.startsWith('mu-data-'))).toEqual([]);
  }, 60_000);

  it('declares the future writer/reader and command triggers without startup activation', () => {
    const features = new FeatureLoader(null);
    defineMUDataFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: 'mu-data', origin: 'core', state: 'declared',
      activation: ['component:MUData', 'component:MUDataWriter', 'component:BarcodeReader', 'command:mu.data', 'command:mu.data.set', 'command:mu.data.find'],
    }]);
  });

  it('routes real spawn/consume/reset emits to the store and releases hooks on dispose', async () => {
    const { plugin, store, events } = await runtime();
    const a = logicalMU(10001), b = logicalMU(10002);
    emitLogicalSpawn(events, a, template()); emitLogicalSpawn(events, b, template());
    expect(store.size).toBe(2);
    store.set(a.id, 'Code', 'updated', 'test');
    emitLogicalConsume(events, a);
    expect(store.get(a.id, 'Code')).toBeUndefined();
    expect(store.get(b.id, 'Code')).toBe('initial');
    emitSimReset(events);
    expect(store.size).toBe(0);
    // The engine re-emits its preplaced MUs after reset.
    emitLogicalSpawn(events, a, template());
    expect(store.get(a.id, 'Code')).toBe('initial');
    plugin.dispose();
    expect(plugin.handle.active).toBe(false);
    emitLogicalSpawn(events, b, template());
    expect(store.size).toBe(0);
  });

  it('deactivation removes listeners/hooks; reactivation reinstalls each exactly once', async () => {
    const { plugin, store, events } = await runtime();
    plugin.onDeactivate();
    events.emit('simulation-run-started', { runId: 'off', seed: 1 });
    emitLogicalSpawn(events, logicalMU(10003), template());
    expect(unsupported()).toEqual([]);
    expect(store.size).toBe(0);
    plugin.onActivate(); plugin.onActivate();
    emitLogicalSpawn(events, logicalMU(10004), template());
    expect(store.size).toBe(1);
    events.emit('model-cleared');
    expect(store.size).toBe(0);
    emitLogicalSpawn(events, logicalMU(10005), template());
    expect(store.size).toBe(1);
    plugin.dispose();
    events.emit('simulation-run-started', { runId: 'disposed', seed: 1 });
    expect(unsupported()).toEqual([]);
  });

  it('DES is inactive and reports once per run; ending, model clear and dispose retire the entry', async () => {
    const { plugin, store, events, state } = await runtime();
    emitLogicalSpawn(events, logicalMU(10006), template());
    state.simulationMode = 'des';
    let notifications = 0;
    cleanups.push(subscribeProblems(() => notifications++));
    events.emit('simulation-run-started', { runId: 'run-a', seed: 1 });
    events.emit('simulation-run-started', { runId: 'run-a', seed: 1 });
    expect(unsupported()).toHaveLength(1);
    expect(notifications).toBe(1);
    expect(plugin.handle.active).toBe(false);
    emitLogicalSpawn(events, logicalMU(10007), template());
    expect(store.size).toBe(0);
    events.emit('simulation-run-ending', { runId: 'old-run', seed: 1, simTime: 1, status: 'aborted', reason: 'reset' });
    expect(unsupported()).toHaveLength(1);
    events.emit('simulation-run-ending', { runId: 'run-a', seed: 1, simTime: 1, status: 'aborted', reason: 'reset' });
    expect(unsupported()).toEqual([]);
    events.emit('simulation-run-started', { runId: 'run-b', seed: 1 });
    expect(unsupported()).toHaveLength(1);
    events.emit('model-cleared');
    expect(unsupported()).toEqual([]);
    events.emit('simulation-run-started', { runId: 'run-c', seed: 1 });
    plugin.dispose();
    expect(unsupported()).toEqual([]);
    state.simulationMode = 'continuous';
    emitLogicalSpawn(events, logicalMU(10008), template());
    expect(store.size).toBe(0);
  });

  it('joins an already running DES on activation and resumes tracking immediately on a continuous spawn', async () => {
    const { plugin, store, events, state } = await runtime('des', 'existing-run');
    plugin.onActivate();
    expect(unsupported()).toHaveLength(1);
    plugin.onActivate();
    expect(unsupported()).toHaveLength(1);
    state.simulationMode = 'continuous';
    events.emit('simulation-mode-changed', { mode: 'continuous' });
    emitLogicalSpawn(events, logicalMU(10009), template());
    expect(unsupported()).toEqual([]);
    expect(store.get(10009, 'Code')).toBe('initial');
  });
});
