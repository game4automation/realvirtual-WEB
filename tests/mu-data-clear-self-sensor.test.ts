// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2396 phase 1 (G1) — `muData.clearSelfSensorReferences` clears only references that resolve
 * to the Sensor on the component's own node, as ONE history step (commands-mcp 3), with one macro
 * line (commands-mcp 6). A reference to another sensor stays; an empty one is not touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene, Vector3 } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { AABB } from '../src/core/engine/rv-aabb';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { componentSetFields } from '../src/core/hmi/component-commands';
import { ensureMUDataEditCommandsRegistered, CLEAR_SELF_SENSOR_REFERENCES_COMMAND } from '../src/core/hmi/mu-data-edit-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { registerComponentSchema, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const REF = (path: string) => ({ type: 'ComponentReference', path, componentType: 'Sensor' });

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;
let viewer: RVViewer;
let root: Group;
let doc: RvDocument;
let registry: CommandRegistry;
let recorder: MacroRecorder;
let components: (RVMUDataWriter | RVBarcodeReader)[];
let overlay: RvExtrasEditorPlugin;
let stations: Record<'writer' | 'reader' | 'foreign' | 'empty', Object3D>;
const cleanups: Array<() => void> = [];

function block(node: Object3D, type: string): Record<string, unknown> {
  return (node.userData.realvirtual as Record<string, Record<string, unknown>>)[type];
}

beforeEach(() => {
  registerComponentSchema('MUDataWriter', RVMUDataWriter.schema);
  registerComponentSchema('BarcodeReader', RVBarcodeReader.schema);
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext(); setActiveAssetContext(null);
  root = new Group(); root.name = 'Plant';
  root.userData.realvirtual = {};
  const nodes = new NodeRegistry();
  nodes.registerNode('Plant', root);
  const make = (name: string): Object3D => {
    const node = new Object3D(); node.name = name; root.add(node);
    nodes.registerNode(`Plant/${name}`, node);
    return node;
  };
  const sensorOn = (node: Object3D): RVSensor => {
    const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.5, 0.5, 0.5)));
    sensor.UseRaycast = false;
    nodes.register('Sensor', `Plant/${node.name}`, sensor);
    cleanups.push(() => sensor.dispose());
    return sensor;
  };
  const other = make('Other'); const otherSensor = sensorOn(other);
  const writer = make('Writer'); const writerSensor = sensorOn(writer);
  const reader = make('Reader'); const readerSensor = sensorOn(reader);
  const foreign = make('Foreign'); sensorOn(foreign);
  const empty = make('Empty'); sensorOn(empty);
  writer.userData.realvirtual = { MUDataWriter: { Sensor: REF('Plant/Writer'), Field: 'Code' } };
  reader.userData.realvirtual = { BarcodeReader: { Sensor: REF('Plant/Reader'), Field: 'Code' } };
  foreign.userData.realvirtual = { MUDataWriter: { Sensor: REF('Plant/Other'), Field: 'Code' } };
  empty.userData.realvirtual = { MUDataWriter: { Sensor: null, Field: 'Code' } };
  const writerComponent = new RVMUDataWriter(writer); writerComponent.Sensor = writerSensor;
  const readerComponent = new RVBarcodeReader(reader); readerComponent.Sensor = readerSensor;
  const foreignComponent = new RVMUDataWriter(foreign); foreignComponent.Sensor = otherSensor;
  const emptyComponent = new RVMUDataWriter(empty);
  writer.userData._rvComponentInstance = writerComponent;
  reader.userData._rvComponentInstance = readerComponent;
  foreign.userData._rvComponentInstance = foreignComponent;
  empty.userData._rvComponentInstance = emptyComponent;
  stations = { writer, reader, foreign, empty };

  overlay = new RvExtrasEditorPlugin();
  const scene = new Scene(); scene.add(root);
  const transportManager = new RVTransportManager();
  viewer = {
    scene, registry: nodes, currentModelRoot: root, modes: { activeMode: 'hmi' }, simTime: 0,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? overlay : undefined, on: () => () => {}, emit: vi.fn(),
    signalStore: null, drives: [], transportManager,
    markRenderDirty: vi.fn(), markShadowsDirty: vi.fn(),
  } as unknown as RVViewer;
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  components = [writerComponent, readerComponent, foreignComponent, emptyComponent];
  const context: ComponentContext = {
    registry: nodes, signalStore: new SignalStore(), reapply: new SignalReapplyRegistry(),
    scene, root, transportManager,
  };
  for (const component of components) {
    nodes.register(component instanceof RVBarcodeReader ? 'BarcodeReader' : 'MUDataWriter', `Plant/${component.node.name}`, component);
    component.init(context);
    cleanups.push(() => component.dispose());
  }
  doc = new RvDocument({ id: 'clear-self-sensor', name: 'Plant', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  setSceneStore({
    document: doc, acceptsOps: true, applyOp: doc.applyOp.bind(doc), subscribe: () => () => {},
    withTransaction: doc.withTransaction.bind(doc), isTransient: () => true,
  } as unknown as SceneStore);
  registry = new CommandRegistry();
  ensureMUDataEditCommandsRegistered(registry);
  recorder = new MacroRecorder();
});

afterEach(() => {
  recorder.stop();
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe('muData.clearSelfSensorReferences', () => {
  it('clears an aliased node once at its canonical path as one undoable step', async () => {
    block(stations.reader, 'BarcodeReader').Sensor = null;
    const nodes = viewer.registry!;
    expect(nodes.registerAlias('Plant/WriterAlias', stations.writer)).toBe(true);
    // Visit the alias first so the result cannot depend on enumeration order.
    const entries: [string, Object3D][] = [];
    nodes.forEachNode((path, node) => entries.push([path, node]));
    const iteration = vi.spyOn(nodes, 'forEachNode').mockImplementation(callback => {
      for (const [path, node] of entries.slice().reverse()) callback(path, node);
    });
    const writes = vi.spyOn(componentSetFields, 'run');
    try {
      const result = await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'ui', viewer });
      expect(result).toMatchObject({ ok: true, value: {
        cleared: 1, items: [{ path: 'Plant/Writer', componentType: 'MUDataWriter' }],
      } });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(writes.mock.calls[0][1]).toMatchObject({ path: 'Plant/Writer', type: 'MUDataWriter' });
      expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
      expect(doc.opCount).toBe(1);
      await doc.undo();
      expect(block(stations.writer, 'MUDataWriter').Sensor).toEqual(REF('Plant/Writer'));
      expect(doc.opCount).toBe(0);
      await doc.redo();
      expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
      expect(doc.opCount).toBe(1);
    } finally {
      writes.mockRestore();
      iteration.mockRestore();
    }
  });

  it('clears only self references as one undoable step; redo clears again', async () => {
    const rebinds = components.slice(0, 2).map(c => vi.spyOn(c, 'reapplyConfig'));
    const result = await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'ui', viewer });
    expect(result).toMatchObject({ ok: true, value: { cleared: 2 } });
    expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
    expect(block(stations.reader, 'BarcodeReader').Sensor).toBeNull();
    // A reference to another sensor stays; an empty one is untouched.
    expect(block(stations.foreign, 'MUDataWriter').Sensor).toEqual(REF('Plant/Other'));
    expect(block(stations.empty, 'MUDataWriter').Sensor).toBeNull();
    for (const [index, component] of components.slice(0, 2).entries()) {
      expect(rebinds[index]).toHaveBeenCalled();
      expect(component.Sensor).toBeNull();
      expect((component as unknown as { sensor: RVSensor }).sensor.node).toBe(component.node);
      rebinds[index].mockClear();
    }
    expect(doc.opCount).toBe(1);

    await doc.undo();
    expect(block(stations.writer, 'MUDataWriter').Sensor).toEqual(REF('Plant/Writer'));
    expect(block(stations.reader, 'BarcodeReader').Sensor).toEqual(REF('Plant/Reader'));
    for (const [index, component] of components.slice(0, 2).entries()) {
      expect(rebinds[index]).toHaveBeenCalled();
      expect(component.Sensor?.node).toBe(component.node);
      rebinds[index].mockClear();
    }
    expect(doc.opCount).toBe(0);

    await doc.redo();
    expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
    expect(block(stations.reader, 'BarcodeReader').Sensor).toBeNull();
    expect(block(stations.foreign, 'MUDataWriter').Sensor).toEqual(REF('Plant/Other'));
    for (const [index, component] of components.slice(0, 2).entries()) {
      expect(rebinds[index]).toHaveBeenCalled();
      expect(component.Sensor).toBeNull();
      expect((component as unknown as { sensor: RVSensor }).sensor.node).toBe(component.node);
    }
  });

  it('examines numbered station blocks separately from foreign references on the same node', async () => {
    for (const [node, type] of [[stations.writer, 'MUDataWriter'], [stations.reader, 'BarcodeReader']] as const) {
      node.userData.realvirtual[`${type}_2`] = { Sensor: REF(`Plant/${node.name}`) };
      node.userData.realvirtual[`${type}_3`] = { Sensor: REF('Plant/Other') };
    }
    const result = await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'ui', viewer });
    expect(result).toMatchObject({ ok: true, value: { cleared: 4 } });
    for (const [node, type] of [[stations.writer, 'MUDataWriter'], [stations.reader, 'BarcodeReader']] as const) {
      expect(block(node, `${type}_2`).Sensor).toBeNull();
      expect(block(node, `${type}_3`).Sensor).toEqual(REF('Plant/Other'));
    }
    expect(doc.opCount).toBe(1);
    await doc.undo();
    expect(block(stations.reader, 'BarcodeReader_2').Sensor).toEqual(REF('Plant/Reader'));
  });

  it('uses the editor document and rebinds on edit, undo and redo', async () => {
    const asset = scratchAssetDocument(viewer);
    cleanups.push(() => asset.dispose());
    (viewer.modes as unknown as { activeMode: string }).activeMode = 'editor';
    setActiveAssetContext({ viewer, doc: asset });
    const rebind = vi.spyOn(components[0], 'reapplyConfig');
    const result = await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'ui', viewer });
    expect(result, JSON.stringify(result))
      .toMatchObject({ ok: true, value: { cleared: 2 } });
    expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
    expect(rebind).toHaveBeenCalled();
    expect(asset.document.opCount).toBe(1);
    expect(doc.opCount).toBe(0);
    rebind.mockClear();
    await asset.undo();
    expect(block(stations.writer, 'MUDataWriter').Sensor).toEqual(REF('Plant/Writer'));
    expect(rebind).toHaveBeenCalled();
    rebind.mockClear();
    await asset.redo();
    expect(block(stations.writer, 'MUDataWriter').Sensor).toBeNull();
    expect(rebind).toHaveBeenCalled();
  });

  it('refuses while a run lease is held for UI and MCP without writing', async () => {
    const lease = acquireRunLease('clear-test', 'experiment');
    expect(lease).not.toBeNull();
    try {
      for (const origin of ['ui', 'mcp'] as const) {
        expect(await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin, viewer }))
          .toMatchObject({ ok: false, reason: 'experiment-running' });
      }
      expect(doc.opCount).toBe(0);
      expect(block(stations.writer, 'MUDataWriter').Sensor).toEqual(REF('Plant/Writer'));
    } finally { lease?.release(); }
  });

  it('does nothing and adds no history step when no self reference exists', async () => {
    await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'ui', viewer });
    const again = await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin: 'mcp', viewer });
    expect(again).toMatchObject({ ok: true, value: { cleared: 0, items: [] } });
    expect(doc.opCount).toBe(1);
  });

  it('refuses without a loaded model, with the same reason for UI and MCP', async () => {
    (viewer as unknown as { currentModelRoot: null }).currentModelRoot = null;
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute(CLEAR_SELF_SENSOR_REFERENCES_COMMAND, {}, { origin, viewer }))
        .toMatchObject({ ok: false, reason: 'No model is loaded' });
    }
    expect(doc.opCount).toBe(0);
  });

  it('records one macro line', async () => {
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'clear', { name: 'Plant' });
    const result = await runCommandStep({
      command: CLEAR_SELF_SENSOR_REFERENCES_COMMAND, args: {}, registry, recorder, viewer,
    });
    expect(result.recorded).toBe(true);
    recorder.stop();
    const steps = book.macros.get('clear')!.steps as RvMacroCommandStep[];
    expect(steps).toHaveLength(1);
    expect(steps[0].command).toBe(CLEAR_SELF_SENSOR_REFERENCES_COMMAND);
  });
});
