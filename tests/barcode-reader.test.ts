// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../src/interfaces/base-industrial-interface';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import {
  applySchema, getCapabilities, getRegisteredFactories, getSignalSlotFields, resolveComponentRefs,
} from '../src/core/engine/rv-component-registry';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVBarcodeReader, BARCODE_READER_PROBLEM_CODES } from '../src/core/engine/rv-barcode-reader';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import type { MUDataField } from '../src/core/engine/rv-mu-data-types';
import { slotCommand, slotDeclared, slotEdgeBase, slotFeedbackSource, slotFeedbackValue, slotNeutralize } from '../src/core/engine/rv-slot-io';
import { EventEmitter } from '../src/core/rv-events';
import { RngStreamHandle } from '../src/core/rv-rng-streams';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';
import { measureMUDataHotPath } from './helpers/rv-mu-data-allocation-guard';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetProblemsForTests();
});

const READER_ID = 'a51bf650-3795-4503-8ce6-85ae44318f31';
const FIELDS: MUDataField[] = [
  { Name: 'Barcode', Type: 'Text', Default: 'initial', ShowOnLabel: true },
  { Name: 'Variant', Type: 'Int', Default: 7, ShowOnLabel: true },
  { Name: 'Weight', Type: 'Float', Default: 2.75, ShowOnLabel: false },
  { Name: 'Accepted', Type: 'Bool', Default: true, ShowOnLabel: false },
];
const BOOL_SLOTS = ['Busy', 'ReadOK', 'NoRead', 'DataBool'] as const;
const INT_SLOTS = ['DataInt', 'ReadCount'] as const;
type Feedback = typeof BOOL_SLOTS[number] | typeof INT_SLOTS[number] | 'DataFloat' | 'DataText';
const codes = () => getProblems().map(problem => problem.code);

function world(config: Partial<RVBarcodeReader> = {}, initialTrigger = false, expectSceneReady = false,
  seed = 42, occurrence: string | null = null) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Cell'; scene.add(root);
  root.userData.realvirtual = { DESManager: { MasterSeed: seed } };
  const registry = new NodeRegistry(); registry.registerNode('Cell', root);
  const signalStore = new SignalStore();
  const reapply = new SignalReapplyRegistry();
  const events = new EventEmitter<ViewerEvents>();
  const state = { simulationMode: 'continuous' as 'continuous' | 'des' };
  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, {
    events, nodes: registry,
    get simulationMode() { return state.simulationMode; }, activeSimulationRunId: null,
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
  function signal(name: string, value: SignalValue, type: string): string {
    node(name);
    const path = `Cell/${name}`;
    signalStore.register(name, path, value, type);
    return path;
  }
  const trigger = signal('Trigger', initialTrigger, 'PLCOutputBool');
  const outputs = {} as Record<Feedback, string>;
  for (const field of BOOL_SLOTS) outputs[field] = signal(field, false, 'PLCInputBool');
  for (const field of INT_SLOTS) outputs[field] = signal(field, 0, 'PLCInputInt');
  outputs.DataFloat = signal('DataFloat', 0, 'PLCInputFloat');
  outputs.DataText = signal('DataText', '', 'PLCInputText');
  const readerNode = node('Reader'); readerNode.uuid = READER_ID;
  if (occurrence !== null) {
    readerNode.userData.realvirtual = { NodeId: READER_ID };
    registry.registerNodeId(readerNode, occurrence);
  }
  const reader = new RVBarcodeReader(readerNode);
  Object.assign(reader, { Sensor: sensor, Field: 'Variant', Trigger: trigger }, outputs, config);
  const context = { registry, signalStore, scene, root, events, reapply, expectSceneReady } as ComponentContext;
  reader.init(context);
  const store = plugin.handle.store;
  function mu(name = 'Part', fields: MUDataField[] = FIELDS): RVMovingUnit {
    const partNode = node(name); partNode.updateMatrixWorld(true);
    const part = new RVMovingUnit(partNode, 'source', new Vector3(0.05, 0.05, 0.05));
    store.initialize(part.id, { Fields: fields });
    return part;
  }
  function pulse(): void { signalStore.setByPath(trigger, false); signalStore.setByPath(trigger, true); }
  function enter(part: RVMovingUnit): void { sensor.checkOverlap([]); sensor.checkOverlap([part]); }
  function tick(dt = 0.1): void { events.emit('simulation-tick-start'); plugin.onFixedUpdatePost(dt); }
  function feedback(field: Feedback): SignalValue | undefined { return slotFeedbackValue(reader, field); }
  function reset(): void {
    events.emit('simulation-reset'); reapply.reapplyAll(); events.emit('simulation-reset-complete');
  }
  return { plugin, events, state, registry, root, node, signalStore, reapply, sensor, reader, store,
    trigger, outputs, mu, pulse, enter, tick, feedback, reset, context };
}

describe('BarcodeReader (plan-2328 phase 2)', () => {
  it.each([null, undefined])('reads an unset default %s as NoRead without a problem, then reads a written zero', Default => {
    const h = world({ ReadTime: 0 });
    const mu = h.mu('Unset', [{ Name: 'Variant', Type: 'Int', Default, ShowOnLabel: true }]);
    h.enter(mu); h.pulse();
    expect(h.feedback('ReadOK')).toBe(false);
    expect(h.feedback('NoRead')).toBe(true);
    expect(h.feedback('ReadCount')).toBe(1);
    expect(codes()).toEqual([]);
    h.store.set(mu.id, 'Variant', 0, 'test'); h.pulse();
    expect(h.feedback('ReadOK')).toBe(true);
    expect(h.feedback('NoRead')).toBe(false);
    expect(h.feedback('DataInt')).toBe(0);
  });

  it.each(['signal', 'direct'] as const)('keeps a feedback-triggered next read consistent through %s slots', kind => {
    const h = world(kind === 'direct' ? { Trigger: null, ReadOK: null, Busy: null } : {});
    h.enter(h.mu());
    const trigger = () => {
      if (kind === 'signal') h.pulse();
      else { slotCommand(h.reader, 'Trigger', false); slotCommand(h.reader, 'Trigger', true); }
    };
    let restarts = 0;
    const onResult = () => {
      const ok = kind === 'signal' ? h.signalStore.getBoolByPath(h.outputs.ReadOK) : h.feedback('ReadOK');
      if (ok === true && restarts === 0) { restarts++; trigger(); }
    };
    if (kind === 'signal') cleanups.push(h.signalStore.subscribeByPath(h.outputs.ReadOK, onResult));
    else {
      const source = slotFeedbackSource(h.reader, 'ReadOK')!;
      source.addFeedbackListener(onResult);
      cleanups.push(() => source.removeFeedbackListener(onResult));
    }
    trigger(); h.tick(0.2);
    expect(restarts).toBe(1);
    expect(h.feedback('ReadCount')).toBe(1);
    expect(h.feedback('DataInt')).toBe(7);
    expect(h.feedback('Busy')).toBe(true);
    expect(h.feedback('ReadOK')).toBe(false);
    if (kind === 'signal') expect(h.signalStore.getBoolByPath(h.outputs.Busy)).toBe(true);
    // The queued read owns a full fresh ReadTime, not the old completion's timer.
    h.tick(0.1);
    expect(h.feedback('Busy')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
    h.tick(0.1);
    expect(h.feedback('Busy')).toBe(false); expect(h.feedback('ReadCount')).toBe(2);
    expect(h.feedback('ReadOK')).toBe(true);
  });

  it('registers schema-based property editors, units, defaults and PLC slot directions', () => {
    expect(getRegisteredFactories().get('BarcodeReader')?.create(new Object3D(), null)).toBeInstanceOf(RVBarcodeReader);
    expect(getCapabilities('BarcodeReader').authorable).toBe(true);
    expect(Object.keys(RVBarcodeReader.schema)).toEqual([
      'Sensor', 'Field', 'ReaderKind', 'ReadTime', 'NoReadRate', 'TriggerOnEnter', 'Trigger',
      'Busy', 'ReadOK', 'NoRead', 'DataText', 'DataInt', 'DataFloat', 'DataBool', 'ReadCount',
    ]);
    expect(RVBarcodeReader.schema.Sensor).toMatchObject({ type: 'componentRef', default: null });
    expect(RVBarcodeReader.schema.Field).toEqual({ type: 'string', default: '' });
    expect(RVBarcodeReader.schema.ReadTime).toMatchObject({ type: 'number', default: 0.2, min: 0, unit: 's' });
    expect(RVBarcodeReader.schema.NoReadRate).toMatchObject({ type: 'number', default: 0, min: 0, max: 100, unit: '%' });
    expect(RVBarcodeReader.schema.TriggerOnEnter).toEqual({ type: 'boolean', default: false });
    expect(getSignalSlotFields('BarcodeReader')).toEqual([
      { field: 'Trigger', signal: 'PLCOutputBool', direction: 'plcOutput' },
      { field: 'Busy', signal: 'PLCInputBool', direction: 'plcInput' },
      { field: 'ReadOK', signal: 'PLCInputBool', direction: 'plcInput' },
      { field: 'NoRead', signal: 'PLCInputBool', direction: 'plcInput' },
      { field: 'DataText', signal: 'PLCInputText', direction: 'plcInput' },
      { field: 'DataInt', signal: 'PLCInputInt', direction: 'plcInput' },
      { field: 'DataFloat', signal: 'PLCInputFloat', direction: 'plcInput' },
      { field: 'DataBool', signal: 'PLCInputBool', direction: 'plcInput' },
      { field: 'ReadCount', signal: 'PLCInputInt', direction: 'plcInput' },
    ]);
    for (const code of Object.values(BARCODE_READER_PROBLEM_CODES)) {
      expect(PROBLEM_CODE_CLASSIFICATION[code]?.retire, code).toBe('owner-teardown');
    }
  });

  it('resolves explicit Sensor and signal references through the standard loader path', () => {
    const h = world({}, false, true);
    const instance = h.reader as unknown as Record<string, unknown>;
    const ref = (path: string, componentType: string) => ({ type: 'ComponentReference', path, componentType });
    applySchema(instance, RVBarcodeReader.schema, {
      Sensor: ref('Cell/Detector', 'Sensor'), Field: 'Variant', ReadTime: 0,
      Trigger: ref(h.trigger, 'PLCOutputBool'), DataInt: ref(h.outputs.DataInt, 'PLCInputInt'),
      ReadOK: ref(h.outputs.ReadOK, 'PLCInputBool'),
    });
    resolveComponentRefs(instance, h.registry, h.root); h.reader.onSceneReady();
    expect(h.reader.Sensor).toBe(h.sensor); expect(h.reader.DataInt).toBe(h.outputs.DataInt);
    h.enter(h.mu()); h.pulse();
    expect(h.signalStore.getBoolByPath(h.outputs.ReadOK)).toBe(true);
    expect(h.signalStore.getIntByPath(h.outputs.DataInt)).toBe(7);
  });

  it('runs Idle -> Reading -> success using only fixed simulation dt and retains its result', () => {
    const h = world(); h.enter(h.mu());
    expect(h.feedback('Busy')).toBe(false); expect(h.feedback('ReadCount')).toBe(0);
    h.pulse();
    expect(h.feedback('Busy')).toBe(true); expect(h.feedback('ReadOK')).toBe(false);
    expect(h.feedback('NoRead')).toBe(false); expect(h.feedback('ReadCount')).toBe(0);
    // Advancing wall-clock time cannot complete a simulation-time read.
    const now = vi.spyOn(Date, 'now').mockReturnValue(9e12);
    h.tick(0); expect(h.feedback('Busy')).toBe(true); expect(now).not.toHaveBeenCalled();
    h.tick(0.1); expect(h.feedback('Busy')).toBe(true);
    h.tick(0.1);
    expect(h.feedback('Busy')).toBe(false); expect(h.feedback('ReadOK')).toBe(true);
    expect(h.feedback('NoRead')).toBe(false); expect(h.feedback('DataInt')).toBe(7);
    expect(h.feedback('ReadCount')).toBe(1);
    h.tick(100); expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
    expect(h.signalStore.getWriterInventory()).toContainEqual(expect.objectContaining({
      signal: 'DataInt', writerKind: 'component', writerId: `component:BarcodeReader:${READER_ID}`,
    }));
  });

  it('completes the default 0.2-second delay in exactly twelve 60 Hz ticks', () => {
    const h = world(); h.enter(h.mu()); h.pulse();
    for (let i = 0; i < 11; i++) h.tick(1 / 60);
    expect(h.feedback('Busy')).toBe(true);
    h.tick(1 / 60); expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
  });

  it('ignores signal and entry triggers while Busy without restarting, retargeting or drawing RNG', () => {
    const h = world({ TriggerOnEnter: true });
    const a = h.mu('A'), b = h.mu('B'); h.store.set(b.id, 'Variant', 99, 'test');
    const draw = vi.spyOn(RngStreamHandle.prototype, 'next');
    h.enter(a); h.tick(0.1); h.pulse(); h.sensor.checkOverlap([a, b]);
    expect(draw).toHaveBeenCalledTimes(1);
    h.tick(0.1);
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataInt')).toBe(7);
    expect(h.feedback('ReadCount')).toBe(1);
    h.tick(1); expect(h.feedback('ReadCount')).toBe(1); // Busy triggers are never queued.
  });

  it('captures an empty sensor at the edge and fails only after ReadTime, even if an MU enters', () => {
    const h = world(); h.pulse();
    expect(h.feedback('Busy')).toBe(true); expect(h.feedback('NoRead')).toBe(false);
    h.enter(h.mu()); h.tick(0.1); expect(h.feedback('Busy')).toBe(true);
    h.tick(0.1);
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('ReadOK')).toBe(false);
    expect(h.feedback('ReadCount')).toBe(1);
  });

  it('captures occupiedMU at the edge and never substitutes a later occupant', () => {
    const h = world(); const a = h.mu('A'), b = h.mu('B');
    h.enter(a); h.pulse(); h.sensor.checkOverlap([b]); h.tick(0.2);
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('DataInt')).toBe(0);
  });

  it('latches a target exit during Reading, even if it returns before completion', () => {
    const h = world(); const a = h.mu(); h.enter(a); h.pulse();
    h.sensor.checkOverlap([]); h.tick(0.1);
    h.sensor.checkOverlap([a]); h.tick(0.1);
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
  });

  it('latches exit and reentry even when both detections happen before the next reader tick', () => {
    const h = world(); const part = h.mu(); h.enter(part); h.pulse();
    h.sensor.checkOverlap([]); h.sensor.checkOverlap([part]); h.tick(0.2);
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('ReadOK')).toBe(false);
  });

  it.each(['markedForRemoval', 'logicalLifecycleEnded', 'consumed'] as const)('fails when target becomes %s during Reading', reason => {
    const h = world(); const part = h.mu(); h.enter(part); h.pulse();
    if (reason === 'consumed') h.store.delete(part.id);
    else part[reason] = true;
    h.tick(0.2);
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
  });

  it('clears both result flags at each accepted trigger, retaining data until a matching success', () => {
    const h = world(); const part = h.mu(); h.enter(part); h.pulse(); h.tick(0.2);
    expect(h.feedback('ReadOK')).toBe(true);
    h.reader.NoReadRate = 100; h.pulse();
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(false);
    expect(h.feedback('DataInt')).toBe(7);
    h.tick(0.2); expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('ReadCount')).toBe(2);
    h.reader.NoReadRate = 0; h.pulse();
    expect(h.feedback('NoRead')).toBe(false); expect(h.feedback('ReadOK')).toBe(false);
    h.tick(0.2); expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('ReadCount')).toBe(3);
  });

  it.each([0, 100])('NoReadRate %s percent has exact boundary behavior', rate => {
    const h = world({ NoReadRate: rate, ReadTime: 0 }); h.enter(h.mu());
    for (let i = 0; i < 40; i++) {
      h.pulse(); expect(h.feedback('Busy')).toBe(false);
      expect(h.feedback('ReadOK')).toBe(rate === 0); expect(h.feedback('NoRead')).toBe(rate === 100);
      expect(h.feedback('ReadCount')).toBe(i + 1);
    }
  });

  it('ReadTime zero completes synchronously, including an empty target', () => {
    const h = world({ ReadTime: 0 }); h.pulse();
    expect(h.feedback('Busy')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
    h.enter(h.mu()); h.pulse();
    expect(h.feedback('Busy')).toBe(false); expect(h.feedback('ReadOK')).toBe(true);
    expect(h.feedback('ReadCount')).toBe(2);
  });

  it('can complete a zero-time signal trigger delivered during sensor feedback', () => {
    const h = world({ ReadTime: 0 });
    h.sensor.onChanged = occupied => { if (occupied) h.pulse(); };
    h.enter(h.mu());
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataInt')).toBe(7);
    expect(h.feedback('ReadCount')).toBe(1);
  });

  it('draws the NoRead decision at trigger time and freezes delay/probability for the current read', () => {
    const h = world({ NoReadRate: 100 }); h.enter(h.mu());
    const draw = vi.spyOn(RngStreamHandle.prototype, 'next'); h.pulse();
    expect(draw).toHaveBeenCalledTimes(1);
    h.reader.ReadTime = 0; h.reader.NoReadRate = 0; h.reader.reapplyConfig();
    h.tick(0.1); expect(h.feedback('Busy')).toBe(true); h.tick(0.1);
    expect(h.feedback('NoRead')).toBe(true); expect(draw).toHaveBeenCalledTimes(1);
    h.pulse(); expect(h.feedback('ReadOK')).toBe(true); expect(draw).toHaveBeenCalledTimes(2);
  });

  it('uses a deterministic noread stream, reseeds on reset and responds to a changed master seed', () => {
    const h = world({ NoReadRate: 50, ReadTime: 0 }, false, false, 123);
    h.enter(h.mu());
    const expected = new RngStreamHandle(123, READER_ID, 'noread');
    const results: boolean[] = [];
    for (let i = 0; i < 64; i++) {
      h.pulse(); results.push(h.feedback('NoRead') === true);
      expect(results[i]).toBe(expected.next() < 0.5);
    }
    expect(new Set(results).size).toBe(2);
    h.reset(); h.reader.node.name = 'Renamed'; h.root.name = 'Display label';
    for (const result of results) { h.pulse(); expect(h.feedback('NoRead')).toBe(result); }
    h.root.userData.realvirtual.DESManager.MasterSeed = 124; h.reset();
    const changed = new RngStreamHandle(124, READER_ID, 'noread');
    const changedResults: boolean[] = [];
    for (let i = 0; i < 64; i++) {
      h.pulse(); changedResults.push(h.feedback('NoRead') === true);
      expect(changedResults[i]).toBe(changed.next() < 0.5);
    }
    expect(changedResults).not.toEqual(results);
  });

  it('separates identical NodeIds in two occurrences and never seeds from display names or runtime UUIDs', () => {
    const sequences: boolean[][] = [];
    for (const occurrence of ['placement-a', 'placement-b']) {
      const h = world({ NoReadRate: 50, ReadTime: 0 }, false, false, 55, occurrence);
      h.enter(h.mu());
      const expected = new RngStreamHandle(55, `${occurrence}#${READER_ID}`, 'noread');
      h.reader.node.uuid = 'changed-runtime-uuid'; h.reader.node.name = 'Same label';
      h.reset();
      const sequence: boolean[] = [];
      for (let i = 0; i < 32; i++) {
        h.pulse(); sequence.push(h.feedback('NoRead') === true);
        expect(sequence[i]).toBe(expected.next() < 0.5);
      }
      sequences.push(sequence);
    }
    expect(sequences[0]).not.toEqual(sequences[1]);
  });

  it('uses a stable zero master seed in continuous scenes without a DESManager', () => {
    const h = world({ NoReadRate: 50, ReadTime: 0 }); h.enter(h.mu());
    delete h.root.userData.realvirtual.DESManager; h.reset();
    const expected = new RngStreamHandle(0, READER_ID, 'noread');
    for (let i = 0; i < 20; i++) { h.pulse(); expect(h.feedback('NoRead')).toBe(expected.next() < 0.5); }
  });

  it.each([
    ['Variant', 'DataInt', 7], ['Weight', 'DataFloat', 2.75], ['Accepted', 'DataBool', true],
  ] as const)('reads %s through the matching typed slots including numeric promotion', (field, slot, expected) => {
    const h = world({ Field: field, ReadTime: 0 }); h.enter(h.mu()); h.pulse();
    expect(h.feedback(slot)).toBe(expected);
    for (const other of ['DataInt', 'DataFloat', 'DataBool'] as const) {
      if (other !== slot) expect(h.feedback(other)).toBe(slot === 'DataInt' && other === 'DataFloat' ? expected : other === 'DataBool' ? false : 0);
    }
    expect(h.feedback('ReadOK')).toBe(true); expect(codes()).toEqual([]);
    if (slot === 'DataBool') expect(h.signalStore.getBoolByPath(h.outputs[slot])).toBe(expected);
    else expect(h.signalStore.getFloatByPath(h.outputs[slot])).toBe(expected);
  });

  it.each(['Int', 'Float', 'Bool'] as const)('uses the concrete MU field type %s and publishes unbound feedback', type => {
    const config: Partial<RVBarcodeReader> = { Field: 'Value', ReadTime: 0 };
    for (const field of [...BOOL_SLOTS, ...INT_SLOTS, 'DataFloat'] as const) config[field] = null;
    const h = world(config);
    const value = type === 'Bool' ? false : type === 'Float' ? -1.125 : -9;
    const fields: MUDataField[] = [{ Name: 'Value', Type: type, Default: value, ShowOnLabel: false }];
    h.enter(h.mu('Part', fields)); h.pulse();
    expect(h.feedback(`Data${type}`)).toBe(value); expect(h.feedback('ReadOK')).toBe(true);
    expect(h.feedback('ReadCount')).toBe(1);
    expect(h.signalStore.getBoolByPath(h.outputs.ReadOK)).toBe(false);
  });

  it('reads the value present at completion, without coercion or rounding', () => {
    const h = world({ Field: 'Weight' }); const part = h.mu(); h.enter(part); h.pulse();
    h.store.set(part.id, 'Weight', -3.125, 'test'); h.tick(0.2);
    expect(h.feedback('DataFloat')).toBe(-3.125); expect(h.feedback('DataInt')).toBe(0);
  });

  it('TriggerOnEnter reads event MU B exactly once while A remains occupiedMU', () => {
    const h = world({ TriggerOnEnter: true }); const a = h.mu('A'), b = h.mu('B');
    h.store.set(a.id, 'Variant', 11, 'test'); h.store.set(b.id, 'Variant', 22, 'test');
    h.sensor.checkOverlap([a]); h.tick(0.2);
    expect(h.feedback('DataInt')).toBe(11);
    h.sensor.checkOverlap([a, b]);
    expect(h.sensor.occupiedMU).toBe(a); expect(h.feedback('Busy')).toBe(true);
    h.tick(0.1); h.sensor.checkOverlap([a, b]); h.tick(0.1);
    expect(h.feedback('DataInt')).toBe(22); expect(h.feedback('ReadCount')).toBe(2);
    for (let i = 0; i < 10; i++) { h.sensor.checkOverlap([a, b]); h.tick(); }
    expect(h.feedback('ReadCount')).toBe(2);
  });

  it('detects B leaving while occupiedMU A keeps the sensor occupied', () => {
    const h = world({ TriggerOnEnter: true }); const a = h.mu('A'), b = h.mu('B');
    h.sensor.checkOverlap([a]); h.tick(0.2); h.sensor.checkOverlap([a, b]);
    h.sensor.checkOverlap([a]); h.tick(0.2);
    expect(h.sensor.occupiedMU).toBe(a); expect(h.feedback('NoRead')).toBe(true);
    expect(h.feedback('ReadCount')).toBe(2);
  });

  it('keeps logical target identity when the sensor replaces a promoted visual', () => {
    const h = world(); const original = h.mu('Original'); h.enter(original); h.pulse();
    const promoted = new RVMovingUnit(h.node('Promoted'), 'source', new Vector3(0.05, 0.05, 0.05), undefined, original.id);
    h.sensor.replaceTrackedMU(original, promoted); original.markedForRemoval = true;
    h.tick(0.2);
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataInt')).toBe(7);
  });

  it('initial high and reset/reconnect replays establish the level without a rising edge', () => {
    const h = world({}, true); h.enter(h.mu()); h.reapply.reapplyAll(); h.tick(1);
    expect(h.feedback('ReadCount')).toBe(0);
    h.pulse(); h.tick(0.2); expect(h.feedback('ReadCount')).toBe(1);
    h.reset(); h.reapply.reapplyAll(); h.tick(1);
    expect(h.feedback('ReadCount')).toBe(0); expect(h.feedback('Busy')).toBe(false);
    h.signalStore.setByPath(h.trigger, true); h.tick(1); expect(h.feedback('ReadCount')).toBe(0);
    h.pulse(); h.tick(0.2); expect(h.feedback('ReadCount')).toBe(1);
  });

  it('replay of a silently restored high signal rebases a previously low Trigger', () => {
    const h = world({ ReadTime: 0 }); h.enter(h.mu());
    h.signalStore.restoreValuesSilently(new Map<string, SignalValue>([['Trigger', true]]));
    h.reapply.reapplyAll(); expect(h.feedback('ReadCount')).toBe(0);
    h.signalStore.setByPath(h.trigger, true); expect(h.feedback('ReadCount')).toBe(0);
    h.pulse(); expect(h.feedback('ReadCount')).toBe(1);
  });

  it('direct Trigger replay never triggers and dispose releases direct slots and reapply registrations', () => {
    const h = world({ Trigger: null, ReadTime: 0 }); h.enter(h.mu());
    expect(slotDeclared(h.reader, 'Trigger')).toBe('setter'); expect(slotEdgeBase(h.reader, 'Trigger')).toBe(true);
    slotCommand(h.reader, 'Trigger', true, { replay: true }); h.reapply.reapplyAll();
    expect(h.feedback('ReadCount')).toBe(0);
    slotCommand(h.reader, 'Trigger', false); slotCommand(h.reader, 'Trigger', true);
    expect(h.feedback('ReadCount')).toBe(1);
    h.reset(); slotCommand(h.reader, 'Trigger', true, { replay: true });
    expect(h.feedback('ReadCount')).toBe(0);
    slotNeutralize(h.reader, 'Trigger'); slotCommand(h.reader, 'Trigger', true);
    expect(h.feedback('ReadCount')).toBe(1);
    h.reader.dispose(); expect(h.reapply.size).toBe(0); expect(slotDeclared(h.reader, 'Busy')).toBeNull();
  });

  it('reset aborts Reading, clears every output and suppresses sensor refresh triggers', () => {
    const h = world({ TriggerOnEnter: true }); const part = h.mu(); h.enter(part); h.tick(0.2);
    h.reader.Field = 'Weight'; h.reader.reapplyConfig(); h.pulse(); h.tick(0.2);
    h.reader.Field = 'Accepted'; h.reader.reapplyConfig(); h.pulse(); h.tick(0.2);
    h.pulse(); expect(h.feedback('Busy')).toBe(true);
    h.events.emit('simulation-reset'); h.sensor.resetDetection(); h.sensor.checkOverlap([part]);
    h.reapply.reapplyAll(); h.events.emit('simulation-reset-complete');
    for (const field of BOOL_SLOTS) expect(h.feedback(field)).toBe(false);
    for (const field of [...INT_SLOTS, 'DataFloat'] as const) expect(h.feedback(field)).toBe(0);
    h.tick(10); expect(h.feedback('ReadCount')).toBe(0);
    h.pulse(); h.tick(0.2); expect(h.feedback('ReadCount')).toBe(1); expect(h.feedback('DataBool')).toBe(true);
  });

  it.each(['signal', 'direct'] as const)('publishes Barcode text through identified %s feedback', kind => {
    const h = world({ Field: 'Barcode', ReadTime: 0, ...(kind === 'direct' ? { DataText: null } : {}) });
    const part = h.mu(); h.store.set(part.id, 'Barcode', 'P-0042', 'test'); h.enter(part); h.pulse();
    expect(slotDeclared(h.reader, 'DataText')).toBe('feedback');
    expect(h.feedback('DataText')).toBe('P-0042');
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('NoRead')).toBe(false);
    expect(codes()).toEqual([]);
    expect(codes()).not.toContain('mu-data-text-read-unsupported');
    if (kind === 'signal') {
      expect(h.signalStore.getText(h.outputs.DataText)).toBe('P-0042');
      expect(h.signalStore.getWriterInventory()).toContainEqual(expect.objectContaining({
        signal: 'DataText', writerKind: 'component', writerId: `component:BarcodeReader:${READER_ID}`,
      }));
    }
    h.store.set(part.id, 'Barcode', '', 'test'); h.pulse();
    expect(h.feedback('DataText')).toBe(''); expect(h.feedback('ReadOK')).toBe(true);
  });

  it.each(['random', 'absent', 'exit', 'consumed', 'missing-field'] as const)('clears the previous text result on %s NoRead', reason => {
    const h = world({ Field: 'Barcode', ReadTime: 0 });
    const part = h.mu(); h.store.set(part.id, 'Barcode', 'P-0042', 'test'); h.enter(part); h.pulse();
    expect(h.feedback('DataText')).toBe('P-0042');
    h.reader.ReadTime = 0.2;
    if (reason === 'random') h.reader.NoReadRate = 100;
    if (reason === 'absent') h.sensor.checkOverlap([]);
    if (reason === 'missing-field') { h.reader.Field = 'Missing'; h.reader.reapplyConfig(); }
    h.pulse();
    if (reason === 'exit') h.sensor.checkOverlap([]);
    if (reason === 'consumed') h.store.delete(part.id);
    h.tick(0.2);
    expect(h.feedback('DataText')).toBe('');
    expect(h.signalStore.getText(h.outputs.DataText)).toBe('');
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
    expect(codes()).not.toContain('mu-data-text-read-unsupported');
  });

  it.each(['signal', 'direct'] as const)('clears text on reset, config reapply and input replay without a read (%s)', kind => {
    const h = world({ Field: 'Barcode', ReadTime: 0, ...(kind === 'direct' ? { Trigger: null, DataText: null } : {}) });
    const part = h.mu(); h.store.set(part.id, 'Barcode', 'P-0042', 'test'); h.enter(part);
    const trigger = () => {
      if (kind === 'signal') h.pulse();
      else { slotCommand(h.reader, 'Trigger', false); slotCommand(h.reader, 'Trigger', true); }
    };
    for (const action of ['config', 'replay', 'reset']) {
      trigger(); expect(h.feedback('DataText')).toBe('P-0042');
      const count = h.feedback('ReadCount');
      if (action === 'config') h.reader.reapplyConfig();
      else if (action === 'replay') h.reapply.reapplyAll();
      else h.reset();
      expect(h.feedback('DataText')).toBe('');
      expect(h.signalStore.getText(h.outputs.DataText)).toBe('');
      expect(h.feedback('Busy')).toBe(false);
      expect(h.feedback('ReadCount')).toBe(action === 'reset' ? 0 : count);
    }
    h.reader.dispose(); expect(slotDeclared(h.reader, 'DataText')).toBeNull();
  });

  it('treats missing paths as NoRead and retires invalid-path problems on reapply and teardown', () => {
    const h = world({ Field: 'Barcode', ReadTime: 0 }); h.enter(h.mu()); h.pulse();
    expect(codes()).toEqual([]); expect(h.feedback('NoRead')).toBe(false);
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataText')).toBe('initial');
    h.reader.Field = 'Missing'; h.reader.reapplyConfig(); h.pulse();
    expect(codes()).toEqual([]); expect(h.feedback('NoRead')).toBe(true);
    h.reader.Field = 'Missing..'; h.reader.reapplyConfig(); expect(codes()).toContain('mu-data-path');
    h.reader.Field = 'Variant'; h.reader.reapplyConfig(); h.pulse(); expect(codes()).toEqual([]); expect(h.feedback('ReadOK')).toBe(true);
    h.reader.Field = 'Missing..'; h.reader.reapplyConfig(); expect(codes()).toContain('mu-data-path'); h.plugin.onModelCleared();
    expect(codes()).toEqual([]); expect(h.reapply.size).toBe(0);
  });

  it.each([
    ['ReadTime', -1, 'mu-data-invalid-read-time'], ['ReadTime', NaN, 'mu-data-invalid-read-time'],
    ['ReadTime', Infinity, 'mu-data-invalid-read-time'], ['NoReadRate', -1, 'mu-data-invalid-noread-rate'],
    ['NoReadRate', 101, 'mu-data-invalid-noread-rate'], ['NoReadRate', NaN, 'mu-data-invalid-noread-rate'],
  ] as const)('refuses invalid %s = %s visibly without a read', (field, value, code) => {
    const h = world({ [field]: value }); h.enter(h.mu()); h.pulse(); h.tick(1);
    expect(codes()).toContain(code); expect(h.feedback('Busy')).toBe(false); expect(h.feedback('ReadCount')).toBe(0);
    h.reader[field] = 0; h.reader.reapplyConfig();
    expect(codes()).not.toContain(code);
  });

  it('a file without TriggerOnEnter keeps the default false: an MU entering does not start a read', () => {
    const scratch = new RVBarcodeReader(new Object3D());
    applySchema(scratch as unknown as Record<string, unknown>, RVBarcodeReader.schema, { Field: 'Variant' });
    expect(scratch.TriggerOnEnter).toBe(false);
    const h = world({ TriggerOnEnter: scratch.TriggerOnEnter, ReadTime: 0 });
    h.enter(h.mu());
    expect(h.feedback('Busy')).toBe(false);
    expect(h.feedback('ReadCount')).toBe(0);
  });

  it('requires an explicit Sensor and Field and rebinds Sensor without synthesizing entry', () => {
    const h = world({ Sensor: null, Field: '' });
    expect(codes()).toContain('mu-data-no-sensor'); expect(codes()).toContain('mu-data-empty-field');
    const part = h.mu(); h.enter(part);
    h.reader.Sensor = h.sensor; h.reader.Field = 'Variant'; h.reader.reapplyConfig();
    h.sensor.checkOverlap([part]); expect(h.feedback('ReadCount')).toBe(0);
    h.pulse(); h.reader.Sensor = null; h.reader.reapplyConfig(); h.tick(0.2);
    expect(h.feedback('NoRead')).toBe(true);
  });

  it('shares the active gate for DES, ownership, deactivation and model clear', () => {
    const h = world({ ReadTime: 0 }); const part = h.mu(); h.enter(part);
    h.state.simulationMode = 'des'; h.pulse(); expect(h.feedback('ReadCount')).toBe(0);
    h.state.simulationMode = 'continuous'; h.reader.isOwner = false; h.pulse();
    expect(h.feedback('ReadCount')).toBe(0);
    h.reader.isOwner = true; h.pulse(); expect(h.feedback('ReadCount')).toBe(1);
    h.plugin.onDeactivate(); h.store.initialize(part.id, { Fields: FIELDS }); h.pulse();
    expect(h.feedback('ReadCount')).toBe(0);
    h.plugin.onActivate(); h.pulse(); expect(h.feedback('ReadCount')).toBe(1);
    h.plugin.onModelCleared(); h.pulse(); h.enter(part);
    expect(h.reapply.size).toBe(0); expect(codes()).toEqual([]);
  });

  it('does no in-flight work without authority and resumes only through the central active gate', () => {
    const h = world(); h.enter(h.mu()); h.pulse(); h.reader.isOwner = false; h.tick(5);
    expect(h.feedback('Busy')).toBe(true); expect(h.feedback('ReadCount')).toBe(0);
    h.reader.isOwner = true; h.tick(0.2);
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
  });

  it('passes truncated ValueText through the MU and DataText while retaining the writer warning', () => {
    const h = world({ Field: 'Barcode', ReadTime: 0 });
    const writer = new RVMUDataWriter(h.node('TextWriter'));
    Object.assign(writer, { Sensor: h.sensor, Field: 'Barcode', Source: 'Signal' }); writer.init(h.context);
    slotCommand(writer, 'ValueText', 'x'.repeat(255) + '\uD83D\uDE00');
    const part = h.mu(); h.enter(part); h.pulse();
    expect(h.store.get(part.id, 'Barcode')).toBe('x'.repeat(255));
    expect(h.signalStore.getText(h.outputs.DataText)).toBe('x'.repeat(255));
    expect(h.feedback('ReadOK')).toBe(true);
    expect(codes()).toEqual(['mu-data-text-truncated']);
    h.plugin.onModelCleared(); expect(codes()).toEqual([]);
  });

  it('Writer -> Reader roundtrip keeps SN-1 on the MU and reads the written Variant into DataInt', () => {
    const h = world({ ReadTime: 0 });
    const serial = new RVMUDataWriter(h.node('SerialWriter'));
    Object.assign(serial, { Sensor: h.sensor, Field: 'Barcode', Source: 'Pattern' }); serial.init(h.context);
    const variant = new RVMUDataWriter(h.node('VariantWriter'));
    Object.assign(variant, { Sensor: h.sensor, Field: 'Variant', Source: 'Counter', CounterStart: 3 }); variant.init(h.context);
    const a = h.mu('A'); h.enter(a); h.pulse();
    expect(h.store.get(a.id, 'Barcode')).toBe('SN-1'); expect(h.store.get(a.id, 'Variant')).toBe(3);
    expect(h.feedback('DataInt')).toBe(3); expect(h.feedback('ReadOK')).toBe(true);
    const b = h.mu('B'); h.enter(b); h.pulse();
    expect(h.store.get(b.id, 'Barcode')).toBe('SN-2'); expect(h.feedback('DataInt')).toBe(4);
    expect(codes()).toEqual([]);
  });

  it('10,000 active Reading ticks allocate no collections or format strings', () => {
    const h = world({ ReadTime: 2000 });
    const part = h.mu(); h.enter(part); h.pulse(); h.tick(0.1);
    let notifications = 0; cleanups.push(subscribeProblems(() => notifications++));
    const result = measureMUDataHotPath(() => {
      for (let i = 0; i < 10_000; i++) h.tick(0.1);
    });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect(h.feedback('Busy')).toBe(true); expect(h.feedback('ReadCount')).toBe(0);
    expect(h.store.get(part.id, 'Variant')).toBe(7); expect(notifications).toBe(0);
  });

  it.each([false, true])('10,000 active read cycles allocate no collections (target exits=%s)', exits => {
    const h = world({ TriggerOnEnter: true });
    const part = h.mu();
    const inside = [part], empty: RVMovingUnit[] = [];
    // Warm listener tracking, feedback and both sensor sets before measuring.
    const cycle = () => {
      h.sensor.checkOverlap(empty); h.sensor.checkOverlap(inside);
      h.tick(0.1);
      if (exits) h.sensor.checkOverlap(empty);
      h.tick(0.1);
    };
    cycle();
    const before = h.feedback('ReadCount') as number;
    let enters = 0, leaves = 0, notifications = 0;
    const onEnter = () => enters++, onExit = () => leaves++;
    h.sensor.addMuEnterListener(onEnter); h.sensor.addMuExitListener(onExit);
    cleanups.push(() => { h.sensor.removeMuEnterListener(onEnter); h.sensor.removeMuExitListener(onExit); });
    cleanups.push(subscribeProblems(() => notifications++));
    const result = measureMUDataHotPath(() => {
      for (let i = 0; i < 10_000; i++) cycle();
    });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect(enters).toBe(10_000); expect(leaves).toBe(10_000);
    expect(h.feedback('ReadCount')).toBe(before + 10_000);
    expect(h.feedback('Busy')).toBe(false);
    expect(h.feedback('ReadOK')).toBe(!exits); expect(h.feedback('NoRead')).toBe(exits);
    expect(h.feedback('DataInt')).toBe(exits ? 0 : 7); expect(notifications).toBe(0);
  });

  it('10,000 idle fixed ticks allocate no collections and do no store, RNG, feedback or Problems work', () => {
    const h = world();
    const get = vi.spyOn(h.store, 'get'), fields = vi.spyOn(h.store, 'fields');
    const draw = vi.spyOn(RngStreamHandle.prototype, 'next');
    const signalWrites = vi.spyOn(h.signalStore, 'setByPath');
    const split = vi.spyOn(String.prototype, 'split'), join = vi.spyOn(Array.prototype, 'join');
    let notifications = 0; cleanups.push(subscribeProblems(() => notifications++));
    let allocations = 0;
    for (const name of ['Map', 'Set', 'WeakMap', 'WeakSet'] as const) {
      vi.stubGlobal(name, new Proxy(globalThis[name], {
        construct(target, args, newTarget) { allocations++; return Reflect.construct(target, args, newTarget); },
      }));
    }
    allocations = 0; void new Map(); const control = allocations;
    split.mockClear(); join.mockClear(); allocations = 0;
    for (let i = 0; i < 10_000; i++) h.tick();
    const tickAllocations = allocations, splits = split.mock.calls.length, joins = join.mock.calls.length;
    vi.unstubAllGlobals(); split.mockRestore(); join.mockRestore();
    expect(control).toBe(1); expect(tickAllocations).toBe(0); expect(splits).toBe(0); expect(joins).toBe(0);
    expect(get).not.toHaveBeenCalled(); expect(fields).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
    expect(signalWrites).not.toHaveBeenCalled(); expect(notifications).toBe(0);
  });

  it('activates a reader-only baked GLB before construction and releases the reader on model clear', async () => {
    const { createTestViewer } = await import('./helpers/create-test-viewer');
    const { objectToGlb } = await import('../src/core/import/rv-import-object');
    const { getMUDataHandle } = await import('../src/features/mu-data.body');
    const handle = await createTestViewer('webgl', { desRunner: false }); cleanups.push(() => handle.dispose());
    const root = new Object3D(); root.name = 'Cell';
    const detector = new Object3D(); detector.name = 'Detector';
    detector.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: {
      center: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 },
    } };
    const node = new Object3D(); node.name = 'Reader';
    node.userData.realvirtual = { BarcodeReader: {
      Sensor: { type: 'ComponentReference', path: 'Cell/Detector', componentType: 'Sensor' },
      Field: 'Variant', TriggerOnEnter: true, ReadTime: 0,
    } };
    root.add(detector, node);
    await handle.viewer.loadModel('reader.glb', { data: await objectToGlb(root) });
    expect(handle.viewer.features.isActive('mu-data')).toBe(true);
    const reader = handle.viewer.registry!.getByPath<RVBarcodeReader>('BarcodeReader', 'Cell/Reader')!;
    const sensor = handle.viewer.registry!.getByPath<RVSensor>('Sensor', 'Cell/Detector')!;
    expect(reader).toBeInstanceOf(RVBarcodeReader); expect(reader.Sensor).toBe(sensor);
    const store = getMUDataHandle(handle.viewer)!.store;
    const part = new RVMovingUnit(new Object3D(), 'source', new Vector3(0.05, 0.05, 0.05));
    store.initialize(part.id, { Fields: FIELDS }); sensor.checkOverlap([part]);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true); expect(slotFeedbackValue(reader, 'DataInt')).toBe(7);
    handle.viewer.clearModel(); expect(store.size).toBe(0);
    expect(codes().filter(code => code?.startsWith('mu-data-'))).toEqual([]);
  }, 60_000);
});

// Numbered instances are built by the editor helper; loading keeps their extras only.
describe('BarcodeReader numbered editor instances', () => {
  it('constructs each extras key through the editor helper and rebinds a resolved reference', () => {
    const h = world();
    const node = h.reader.node;
    const blocks = {
      BarcodeReader: { Field: 'Code', Sensor: null },
      BarcodeReader_2: { Field: 'Code', Sensor: { type: 'ComponentReference', path: 'Missing', componentType: 'Sensor' } },
    };
    node.userData.realvirtual = blocks;
    const own = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.5, 0.5, 0.5)));
    own.UseRaycast = false;
    h.registry.register('Sensor', h.registry.getPathForNode(node)!, own);
    cleanups.push(() => own.dispose());
    const factory = getRegisteredFactories().get('BarcodeReader')!;
    const deps = {
      scene: h.context.scene, registry: h.registry, signalStore: h.signalStore,
      transportManager: new RVTransportManager(), events: h.events, reapply: h.reapply,
    };
    deps.transportManager.scene = h.context.scene;
    const instances = Object.entries(blocks).map(([key, extras]) => {
      const station = constructComponentOnNode(deps, node, key, { ...extras }) as RVBarcodeReader;
      expect(station).toBeInstanceOf(RVBarcodeReader);
      cleanups.push(() => station.dispose());
      expect(station.extrasKey).toBe(key);
      return station;
    });
    const bound = (station: RVBarcodeReader) => (station as unknown as { sensor: RVSensor | null }).sensor;
    expect(bound(instances[0])).toBe(own);
    expect(bound(instances[1])).toBeNull();
    expect(getProblems().find(problem => problem.code === 'mu-data-no-sensor')?.detail)
      .toContain('Sensor reference does not resolve');
    applySchema(instances[1] as unknown as Record<string, unknown>, factory.schema, {
      Field: 'Code',
      Sensor: { type: 'ComponentReference', componentType: 'Sensor', path: h.registry.getPathForNode(h.sensor.node)! },
    });
    resolveComponentRefs(instances[1] as unknown as Record<string, unknown>, h.registry, h.root);
    instances[1].reapplyConfig();
    expect(bound(instances[1])).toBe(h.sensor);
    expect(bound(instances[0])).toBe(own);
    expect(getProblems().filter(problem => problem.code === 'mu-data-no-sensor')).toHaveLength(0);
  });
});
