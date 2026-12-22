// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Object3D, Scene, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { applySchema, resolveComponentRefs } from '../src/core/engine/rv-component-registry';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ComponentSection, withSeededDefaults } from '../src/core/hmi/rv-component-section';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { EventEmitter } from '../src/core/rv-events';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import { makeArenaViewerStub } from './helpers/editor-arena-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

type ReaderKind = RVBarcodeReader['ReaderKind'];
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const dispose of cleanups.splice(0).reverse()) dispose();
  resetProblemsForTests();
});

/** Same sensor, signal, MUDataPlugin and fixed-tick setup as barcode-reader.test.ts. */
function world(kind?: ReaderKind, noReadRate = 0) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Cell'; scene.add(root);
  root.userData.realvirtual = { DESManager: { MasterSeed: 42 } };
  const registry = new NodeRegistry(); registry.registerNode('Cell', root);
  const signalStore = new SignalStore();
  const reapply = new SignalReapplyRegistry();
  const events = new EventEmitter<ViewerEvents>();
  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, {
    events, nodes: registry, simulationMode: 'continuous', activeSimulationRunId: null,
  } as unknown as PluginContext);
  cleanups.push(() => plugin.dispose());

  function node(name: string): Object3D {
    const result = new Object3D(); result.name = name; root.add(result);
    registry.registerNode(`Cell/${name}`, result);
    return result;
  }
  const sensorNode = node('Detector');
  const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(0.5, 0.5, 0.5)));
  sensor.UseRaycast = false;
  registry.register('Sensor', 'Cell/Detector', sensor);
  cleanups.push(() => sensor.dispose());
  function signal(name: string, value: boolean | number, type: string): string {
    node(name);
    const path = `Cell/${name}`;
    signalStore.register(name, path, value, type);
    return path;
  }
  const ref = (path: string, componentType: string) => ({ type: 'ComponentReference', path, componentType });
  const data: Record<string, unknown> = {
    Sensor: ref('Cell/Detector', 'Sensor'), Field: 'Variant', ReadTime: 0.2, NoReadRate: noReadRate,
    TriggerOnEnter: true,
    ReadOK: ref(signal('ReadOK', false, 'PLCInputBool'), 'PLCInputBool'),
    DataInt: ref(signal('DataInt', 0, 'PLCInputInt'), 'PLCInputInt'),
    ...(kind === undefined ? {} : { ReaderKind: kind }),
  };
  const readerNode = node('Reader');
  readerNode.uuid = 'a51bf650-3795-4503-8ce6-85ae44318f31';
  readerNode.userData.realvirtual = { BarcodeReader: data };
  const reader = new RVBarcodeReader(readerNode);
  applySchema(reader as unknown as Record<string, unknown>, RVBarcodeReader.schema, data);
  resolveComponentRefs(reader as unknown as Record<string, unknown>, registry, root);
  registry.register('BarcodeReader', 'Cell/Reader', reader);
  reader.init({ registry, signalStore, scene, root, events, reapply } as ComponentContext);
  const partNode = node('Part'); partNode.updateMatrixWorld(true);
  const part = new RVMovingUnit(partNode, 'source', new Vector3(0.05, 0.05, 0.05));
  plugin.handle.store.initialize(part.id, {
    Fields: [{ Name: 'Variant', Type: 'Int', Default: 7, ShowOnLabel: true }],
  });
  const viewer = makeArenaViewerStub({ scene, registry, signalStore, currentModelRoot: root }) as unknown as RVViewer;
  const enter = () => sensor.checkOverlap([part]);
  const tick = (dt: number) => { events.emit('simulation-tick-start'); plugin.onFixedUpdatePost(dt); };
  const feedback = () => Object.fromEntries(
    ['Busy', 'ReadOK', 'NoRead', 'DataInt', 'DataFloat', 'DataBool', 'ReadCount']
      .map(field => [field, slotFeedbackValue(reader, field)]),
  );
  const config = () => Object.fromEntries(Object.keys(RVBarcodeReader.schema)
    .filter(field => field !== 'ReaderKind')
    .map(field => [field, field === 'Sensor' ? registry.getPathForNode(reader.Sensor!.node)
      : (reader as unknown as Record<string, unknown>)[field]]));
  return {
    root, reader, signalStore, viewer, enter, tick, feedback, config, part, store: plugin.handle.store,
    // Field edits replace the component extras object so inspector rows refresh.
    get data(): Record<string, unknown> { return readerNode.userData.realvirtual.BarcodeReader; },
  };
}

describe('BarcodeReader.ReaderKind (plan-2361, test 9.1)', () => {
  it('defaults an old reader to Barcode in runtime and web_component_get without writing extras', async () => {
    const h = world();
    const before = JSON.stringify(h.data);
    expect(h.reader.ReaderKind).toBe('Barcode');
    const tools = new McpSceneTools(() => h.viewer);
    expect(JSON.parse(await tools.webComponentGet('Cell/Reader', 'BarcodeReader')).properties.ReaderKind).toBe('Barcode');
    expect(h.data).not.toHaveProperty('ReaderKind');
    expect(JSON.stringify(h.data)).toBe(before);
  });

  it.each(['RFID', 'DataMatrix'] as const)('%s changes no other configuration or read results', async kind => {
    for (const noReadRate of [0, 100]) {
      const baseline = world('Barcode', noReadRate);
      const h = world(undefined, noReadRate);
      const before = h.config();
      const doc = scratchAssetDocument(h.viewer);
      cleanups.push(() => doc.dispose());
      await doc.setFieldAwaited('Cell/Reader', 'BarcodeReader', 'ReaderKind', kind, undefined);
      expect(h.reader.ReaderKind).toBe(kind);
      expect(h.config()).toEqual(before);
      expect(h.config()).toEqual(baseline.config());
      baseline.enter(); h.enter();
      expect(h.feedback()).toEqual(baseline.feedback());
      expect(h.feedback().Busy).toBe(true);
      baseline.tick(0.1); h.tick(0.1);
      expect(h.feedback()).toEqual(baseline.feedback());
      baseline.tick(0.1); h.tick(0.1);
      expect(h.feedback()).toEqual(baseline.feedback());
      expect(h.feedback()).toMatchObject({
        Busy: false, ReadOK: noReadRate === 0, NoRead: noReadRate === 100,
        DataInt: noReadRate === 0 ? 7 : 0, ReadCount: 1,
      });
      expect(h.signalStore.getBoolByPath('Cell/ReadOK')).toBe(noReadRate === 0);
      expect(h.signalStore.getIntByPath('Cell/DataInt')).toBe(noReadRate === 0 ? 7 : 0);
      expect(h.config()).toEqual(before);
      expect(h.store.get(h.part.id, 'Variant')).toBe(7);
    }
  });

  it('declares the unitless enum and derives an absent inspector row without mutating authored data', () => {
    expect(RVBarcodeReader.schema.ReaderKind).toEqual({
      type: 'enum', enumMap: { Barcode: 'Barcode', DataMatrix: 'DataMatrix', RFID: 'RFID' }, default: 'Barcode',
    });
    const data = { Field: 'Variant' };
    expect(withSeededDefaults('BarcodeReader', data)).toMatchObject({ ReaderKind: 'Barcode' });
    const onFieldEdit = vi.fn();
    render(createElement(ComponentSection, {
      nodePath: 'Cell/Reader', componentType: 'BarcodeReader', data, overriddenFields: new Set<string>(),
      consumedOnly: true, onFieldEdit, onFieldReset() {}, onResetComponent() {}, viewer: null, signalStore: null,
    }));
    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe('Barcode');
    expect(onFieldEdit).not.toHaveBeenCalled();
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Barcode', 'DataMatrix', 'RFID']);
    fireEvent.click(screen.getByRole('option', { name: 'RFID' }));
    expect(onFieldEdit).toHaveBeenCalledWith('ReaderKind', 'RFID');
    expect(data).toEqual({ Field: 'Variant' });
  });

  it.each([undefined, null, 'Barcode', 'RFID', 'DataMatrix'])('keeps the schema dropdown for %s', value => {
    render(createElement(FieldRow, {
      fieldName: 'ReaderKind', value, descriptor: RVBarcodeReader.schema.ReaderKind,
      status: 'consumed', isOverridden: false, onEdit() {}, onReset() {}, viewer: null, signalStore: null,
    }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent))
      .toEqual(expect.arrayContaining(['Barcode', 'DataMatrix', 'RFID']));
  });

  it.each([undefined, 'Barcode', 'RFID', 'DataMatrix'] as const)('preserves authored extras through GLB save/reload (%s)', async kind => {
    const root = new Object3D(); root.name = 'Cell';
    const node = new Object3D(); node.name = 'Reader'; root.add(node);
    const data = { Field: 'Variant', ReadTime: 0.2, ...(kind === undefined ? {} : { ReaderKind: kind }) };
    node.userData.realvirtual = { BarcodeReader: data };
    const before = JSON.stringify(data);
    const reader = new RVBarcodeReader(node);
    applySchema(reader as unknown as Record<string, unknown>, RVBarcodeReader.schema, data);
    expect(reader.ReaderKind).toBe(kind ?? 'Barcode');
    const bytes = await exportAssetGlb(root);
    const json = readGlbJson(bytes)! as {
      nodes: Array<{ name?: string; extras?: { realvirtual?: { BarcodeReader?: unknown } } }>;
    };
    const saved = json.nodes.find(entry => entry.name === 'Reader')!.extras!.realvirtual!.BarcodeReader;
    expect(JSON.stringify(saved)).toBe(before);
    const gltf = await new GLTFLoader().parseAsync(bytes, '');
    const reloadedNode = gltf.scene.getObjectByName('Reader')!;
    const reloadedData = reloadedNode.userData.realvirtual.BarcodeReader as Record<string, unknown>;
    expect(JSON.stringify(reloadedData)).toBe(before);
    const reloaded = new RVBarcodeReader(reloadedNode);
    applySchema(reloaded as unknown as Record<string, unknown>, RVBarcodeReader.schema, reloadedData);
    expect(reloaded.ReaderKind).toBe(kind ?? 'Barcode');
    if (kind === undefined) expect(reloadedData).not.toHaveProperty('ReaderKind');
    expect(JSON.stringify(data)).toBe(before);
  });

  it('edits, undoes and redoes the kind through the existing document history', async () => {
    const h = world();
    const before = JSON.stringify(h.data);
    const config = h.config();
    const doc = scratchAssetDocument(h.viewer);
    cleanups.push(() => doc.dispose());
    await doc.setFieldAwaited('Cell/Reader', 'BarcodeReader', 'ReaderKind', 'RFID', undefined);
    expect(h.reader.ReaderKind).toBe('RFID');
    expect(h.data.ReaderKind).toBe('RFID');
    expect(h.config()).toEqual(config);
    await doc.undo();
    expect(h.reader.ReaderKind).toBe('Barcode');
    expect(JSON.stringify(h.data)).toBe(before);
    expect(h.data).not.toHaveProperty('ReaderKind');
    expect(h.config()).toEqual(config);
    await doc.redo();
    expect(h.reader.ReaderKind).toBe('RFID');
    expect(h.data.ReaderKind).toBe('RFID');
    expect(h.config()).toEqual(config);
    expect(doc.ops).toHaveLength(1);
  });
});
