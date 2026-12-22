// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import odt from '../schema/v1/rv-odt.json';
import { addSignal, registerSignal, signalSpecsFromSchema, SIGNAL_TYPES } from '../src/core/engine/rv-signal-construction';
import { traverseAndRegister } from '../src/core/engine/rv-scene-loader';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { clearProblemsOfCode, getProblems } from '../src/core/hmi/problems-store';
import { getFieldDescriptor, getSignalSlotFields, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import '../src/core/engine/rv-barcode-reader';
import '../src/core/engine/rv-mu-data-writer';

beforeEach(() => {
  clearProblemsOfCode('signal-text-invalid-seed');
  clearProblemsOfCode('signal-text-truncated');
});

describe('text signals from GLB extras', () => {
  it('creates text signals and schema-derived slot seeds as empty strings', () => {
    const store = new SignalStore();
    const owner = new Object3D(); owner.name = 'Reader';
    const signal = addSignal(owner, 'Code', 'PLCInputText', store, new NodeRegistry());
    expect(store.getText(signal.name)).toBe('');
    expect(signal.node.userData.realvirtual.PLCInputText.Status.Value).toBe('');
    expect(signalSpecsFromSchema(loadSchemaFromSpec('BarcodeReader'))).toContainEqual({ slot: 'DataText', type: 'PLCInputText', seed: '' });
    expect(getProblems().filter(p => p.code === 'signal-text-invalid-seed')).toEqual([]);
  });

  it.each(['PLCOutputText', 'PLCInputText'])('registers %s with its string seed, registry identity and limit', (type) => {
    const store = new SignalStore();
    const registry = new NodeRegistry();
    const node = new Object3D(); node.name = 'Recipe';
    expect(registerSignal(node, type, { Status: { Value: '0042😀end' }, MaxLength: 5 }, 'PLC/Recipe', store, registry)).toBe(true);
    expect(store.getType('Recipe')).toBe(type);
    // The UTF-16 limit never splits the surrogate pair.
    expect(store.getText('Recipe')).toBe('0042');
    expect(registry.getByPath(type, 'PLC/Recipe')).toEqual({ address: 'PLC/Recipe', signalName: 'Recipe' });
    store.set('Recipe', 'abcdefgh');
    expect(store.getText('Recipe')).toBe('abcde');
    expect(getProblems().filter(p => p.code === 'signal-text-truncated')).toHaveLength(1);
  });

  it.each([undefined, null, 42, false, {}])('uses an empty seed and reports a problem for %j', (value) => {
    const store = new SignalStore();
    const node = new Object3D(); node.name = 'Code';
    registerSignal(node, 'PLCOutputText', { Status: { Value: value } }, 'PLC/Code', store, new NodeRegistry());
    expect(store.getText('Code')).toBe('');
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'signal-text-invalid-seed', nodePath: 'PLC/Code' }));
    registerSignal(node, 'PLCOutputText', { Status: { Value: '' } }, 'PLC/Code', store, new NodeRegistry());
    expect(getProblems().filter(p => p.code === 'signal-text-invalid-seed')).toEqual([]);
  });

  it('preserves numeric-looking text and empty strings with the default limit', () => {
    const store = new SignalStore();
    registerSignal(new Object3D(), 'PLCInputText', { Name: 'Code', Status: { Value: '0042' } }, 'Code', store, new NodeRegistry());
    expect(store.get('Code')).toBe('0042');
    store.set('Code', '');
    expect(store.get('Code')).toBe('');
  });

  it('loads an old GLB with exactly the previous numeric signal list', async () => {
    // Read the shipped Unity hierarchy/extras without decoding its Draco meshes.
    const bytes = await (await fetch('/embed/vignettes/conveyor-sensor.glb')).arrayBuffer();
    const jsonLength = new DataView(bytes).getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)));
    const nodes: Object3D[] = gltf.nodes.map((entry: { name?: string; extras?: { realvirtual?: Record<string, unknown> } }) => {
      const node = new Object3D(); node.name = entry.name ?? '';
      node.userData.realvirtual = Object.fromEntries(Object.entries(entry.extras?.realvirtual ?? {}).filter(([type]) => type.startsWith('PLC')));
      return node;
    });
    gltf.nodes.forEach((entry: { children?: number[] }, i: number) => entry.children?.forEach(child => nodes[i].add(nodes[child])));
    const scene = new Object3D();
    for (const index of gltf.scenes[gltf.scene ?? 0].nodes) scene.add(nodes[index]);
    const legacy = new SignalStore();
    const previousTypes = ['PLCOutputBool', 'PLCInputBool', 'PLCOutputFloat', 'PLCInputFloat', 'PLCOutputInt', 'PLCInputInt'];
    scene.traverse(node => {
      const extras = node.userData.realvirtual;
      for (const type of previousTypes) {
        const data = extras?.[type];
        if (!data) continue;
        legacy.register(data.Name || node.name, NodeRegistry.computeNodePath(node), data.Status?.Value ?? (type.includes('Bool') ? false : 0), type);
      }
    });
    const store = new SignalStore();
    traverseAndRegister(scene, new NodeRegistry(), store, new Map());
    expect([...legacy.getAll()]).not.toHaveLength(0);
    expect([...legacy.getAll()]).toEqual([
      ['EntryConveyorStart', true], ['ExitConveyorStart', true],
      ['EntryConveyorSensor', false], ['ExitConveyorSensor', false],
    ]);
    expect([...store.getAll()]).toEqual([...legacy.getAll()]);
    for (const name of legacy.getAll().keys()) {
      expect(store.getType(name)).toBe(legacy.getType(name));
      expect(store.getPath(name)).toBe(legacy.getPath(name));
    }
  });

  it('declares text signals, readonly seeds and the two text slots in the schema', () => {
    for (const type of ['PLCOutputText', 'PLCInputText'] as const) {
      expect(SIGNAL_TYPES).toContain(type);
      expect(odt.signals[type]).toEqual({ $ref: `#/$defs/${type}` });
      expect(odt.$defs[type].properties.Status.properties.Value).toEqual({ type: 'string', default: '' });
      expect(getFieldDescriptor(type, 'Status')?.readonly).toBe(true);
      expect(loadSchemaFromSpec(type).MaxLength).toMatchObject({ type: 'number', integer: true, min: 0, max: 4096, default: 0 });
    }
    expect(getSignalSlotFields('BarcodeReader')).toContainEqual(expect.objectContaining({ field: 'DataText', signal: 'PLCInputText', direction: 'plcInput' }));
    expect(getSignalSlotFields('MUDataWriter')).toContainEqual(expect.objectContaining({ field: 'ValueText', signal: 'PLCOutputText', direction: 'plcOutput' }));
  });
});
