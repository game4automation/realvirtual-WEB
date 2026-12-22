// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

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
import { RVMUDataWriter, MU_DATA_WRITER_PROBLEM_CODES } from '../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { MU_DATA_MAX_TEXT_LENGTH, type MUDataField, type MUDataType } from '../src/core/engine/rv-mu-data-types';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { slotCommand, slotDeclared, slotEdgeBase, slotFeedbackValue, slotNeutralize } from '../src/core/engine/rv-slot-io';
import { EventEmitter } from '../src/core/rv-events';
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

const FIELDS: MUDataField[] = [
  { Name: 'Code', Type: 'Text', Default: 'initial', ShowOnLabel: true },
  { Name: 'Count', Type: 'Int', Default: 0, ShowOnLabel: true },
  { Name: 'Weight', Type: 'Float', Default: 0, ShowOnLabel: false },
  { Name: 'Accepted', Type: 'Bool', Default: false, ShowOnLabel: false },
];

function world(config: Partial<RVMUDataWriter> = {}, initialTrigger = false, expectSceneReady = false) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const registry = new NodeRegistry();
  registry.registerNode('Cell', root);
  const signalStore = new SignalStore();
  const reapply = new SignalReapplyRegistry();
  const events = new EventEmitter<ViewerEvents>();
  const state = { simulationMode: 'continuous' as 'continuous' | 'des' };
  const plugin = new MUDataPlugin();
  plugin.init({} as RVViewer, {
    events, nodes: registry,
    get simulationMode() { return state.simulationMode; },
    activeSimulationRunId: null,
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
  const valueInt = signal('Int', 17, 'PLCOutputInt');
  const valueFloat = signal('Float', 2.75, 'PLCOutputFloat');
  const valueBool = signal('Bool', true, 'PLCOutputBool');
  const valueText = signal('Text', 'P-0042', 'PLCOutputText');
  const written = signal('Written', false, 'PLCInputBool');
  const writer = new RVMUDataWriter(node('Writer'));
  Object.assign(writer, { Sensor: sensor, Field: 'Code', Constant: 'written', Trigger: trigger, Written: written }, config);
  const context = { registry, signalStore, scene, root, events, reapply, expectSceneReady } as ComponentContext;
  writer.init(context);
  const store = plugin.handle.store;

  function mu(name = 'Part', fields: MUDataField[] = FIELDS): RVMovingUnit {
    const partNode = node(name);
    partNode.updateMatrixWorld(true);
    const part = new RVMovingUnit(partNode, 'source', new Vector3(0.05, 0.05, 0.05));
    store.initialize(part.id, { Fields: fields });
    return part;
  }
  function pulse(): void {
    signalStore.setByPath(trigger, false);
    signalStore.setByPath(trigger, true);
  }
  function enter(part: RVMovingUnit): void {
    sensor.checkOverlap([]);
    sensor.checkOverlap([part]);
  }
  return { plugin, events, state, registry, root, node, signalStore, reapply, sensor, writer, store,
    trigger, valueInt, valueFloat, valueBool, valueText, written, mu, pulse, enter, context };
}

const codes = () => getProblems().map(problem => problem.code);

describe('MUDataWriter (plan-2328 phase 1)', () => {
  it.each(['signal', 'direct'] as const)('releases and restores station listeners and replay registrations once (%s)', kind => {
    const h = world({ Trigger: kind === 'direct' ? null : 'Cell/Trigger',
      Field: 'Count', Source: 'Counter', TriggerOnEnter: false });
    const reader = new RVBarcodeReader(h.node('Reader'));
    Object.assign(reader, { Sensor: h.sensor, Field: 'Count', Trigger: h.writer.Trigger, ReadTime: 0.2 });
    reader.init(h.context);
    const tracking = h.sensor as unknown as {
      muEnterListeners: unknown[]; muExitListeners: unknown[];
      _inside: Set<RVMovingUnit>; _insideNext: Set<RVMovingUnit>;
    };
    const part = h.mu(); h.enter(part);
    const trigger = () => {
      if (kind === 'signal') h.pulse();
      else for (const station of [h.writer, reader]) {
        slotCommand(station, 'Trigger', false); slotCommand(station, 'Trigger', true);
      }
    };
    trigger();
    expect(h.reapply.size).toBe(2);
    expect(tracking.muEnterListeners).toHaveLength(2);
    expect(tracking.muExitListeners).toHaveLength(1);
    expect(tracking._inside.size).toBe(1);
    expect(h.signalStore.listenerCount('Trigger')).toBe(kind === 'signal' ? 2 : 0);
    for (let cycle = 0; cycle < 3; cycle++) {
      h.plugin.onDeactivate(); h.plugin.onDeactivate();
      expect(h.reapply.size).toBe(0);
      expect(h.signalStore.listenerCount('Trigger')).toBe(0);
      expect(tracking.muEnterListeners).toHaveLength(0);
      expect(tracking.muExitListeners).toHaveLength(0);
      expect(tracking._inside.size + tracking._insideNext.size).toBe(0);
      h.store.initialize(part.id, { Fields: FIELDS });
      h.enter(part); trigger(); h.reapply.reapplyAll();
      h.plugin.onFixedUpdatePost(1);
      expect(h.store.get(part.id, 'Count')).toBe(0);
      expect(slotFeedbackValue(reader, 'Busy')).toBe(false);
      expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
      expect(tracking._inside.size + tracking._insideNext.size).toBe(0);
      // Config application while disabled must not reattach anything either.
      h.writer.reapplyConfig(); reader.reapplyConfig();
      expect(tracking.muEnterListeners).toHaveLength(0); expect(h.reapply.size).toBe(0);
      h.plugin.onActivate(); h.plugin.onActivate();
      expect(tracking.muEnterListeners).toHaveLength(2);
      expect(tracking.muExitListeners).toHaveLength(1);
      expect(h.signalStore.listenerCount('Trigger')).toBe(kind === 'signal' ? 2 : 0);
      expect(h.reapply.size).toBe(2);
      h.reapply.reapplyAll();
      h.enter(part);
      expect(h.store.get(part.id, 'Count')).toBe(0);
      expect(slotFeedbackValue(reader, 'Busy')).toBe(false);
      trigger();
      expect(h.store.get(part.id, 'Count')).toBe(1);
      expect(slotFeedbackValue(reader, 'Busy')).toBe(true);
      h.plugin.onFixedUpdatePost(0.2);
      expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    }
  });

  it('registers the component and standard schema editors with PLC directions', () => {
    expect(getRegisteredFactories().get('MUDataWriter')?.create(new Object3D(), null))
      .toBeInstanceOf(RVMUDataWriter);
    expect(getCapabilities('MUDataWriter').authorable).toBe(true);
    expect(Object.keys(RVMUDataWriter.schema)).toEqual([
      'Sensor', 'Field', 'Source', 'TextAs', 'Constant', 'Pattern', 'CounterStart', 'TriggerOnEnter',
      'Trigger', 'ValueText', 'ValueInt', 'ValueFloat', 'ValueBool', 'Written',
    ]);
    expect(RVMUDataWriter.schema.Sensor).toMatchObject({ type: 'componentRef', default: null });
    expect(RVMUDataWriter.schema.Field).toEqual({ type: 'string', default: '' });
    expect(RVMUDataWriter.schema.Source).toMatchObject({ type: 'enum', default: 'Constant',
      enumMap: { Constant: 'Constant', Signal: 'Signal', Counter: 'Counter', Pattern: 'Pattern', SimTime: 'SimTime' } });
    expect(RVMUDataWriter.schema.TextAs).toMatchObject({ type: 'enum', default: 'Text',
      enumMap: { Text: 'Text', Json: 'Json' } });
    expect(RVMUDataWriter.schema.CounterStart).toMatchObject({ type: 'number', default: 1, min: 0, step: 1 });
    expect(getSignalSlotFields('MUDataWriter')).toEqual([
      { field: 'Trigger', signal: 'PLCOutputBool', direction: 'plcOutput' },
      { field: 'ValueText', signal: 'PLCOutputText', direction: 'plcOutput' },
      { field: 'ValueInt', signal: 'PLCOutputInt', direction: 'plcOutput' },
      { field: 'ValueFloat', signal: 'PLCOutputFloat', direction: 'plcOutput' },
      { field: 'ValueBool', signal: 'PLCOutputBool', direction: 'plcOutput' },
      { field: 'Written', signal: 'PLCInputBool', direction: 'plcInput' },
    ]);
    for (const code of Object.values(MU_DATA_WRITER_PROBLEM_CODES)) {
      expect(PROBLEM_CODE_CLASSIFICATION[code]?.retire, code).toBe('owner-teardown');
    }
  });

  it('resolves Sensor and signal ComponentReferences through the standard loader path', () => {
    const h = world({}, false, true);
    const instance = h.writer as unknown as Record<string, unknown>;
    const ref = (path: string, componentType: string) => ({ type: 'ComponentReference', path, componentType });
    applySchema(instance, RVMUDataWriter.schema, {
      Sensor: ref('Cell/Detector', 'Sensor'), Field: 'Count', Source: 'Signal', TriggerOnEnter: false,
      Trigger: ref(h.trigger, 'PLCOutputBool'), ValueInt: ref(h.valueInt, 'PLCOutputInt'),
      Written: ref(h.written, 'PLCInputBool'),
    });
    resolveComponentRefs(instance, h.registry, h.root);
    h.writer.onSceneReady();
    expect(h.writer.Sensor).toBe(h.sensor);
    expect(h.writer.ValueInt).toBe(h.valueInt);
    const part = h.mu(); h.enter(part); h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(17);
  });

  it.each([
    ['Code', '  SN-12  ', '  SN-12  '], ['Code', '', ''], ['Code', 'x'.repeat(256), 'x'.repeat(256)],
    ['Count', '42', 42], ['Count', ' -12 ', -12], ['Count', '1e2', 100],
    ['Weight', '1.25', 1.25], ['Weight', '-2.5e-2', -0.025],
    ['Accepted', 'true', true], ['Accepted', ' FALSE ', false],
  ] as const)('parses Constant %s = %s using the concrete field type', (field, constant, expected) => {
    const h = world({ Field: field, Constant: constant });
    const part = h.mu(); h.enter(part);
    expect(h.store.get(part.id, field)).toBe(expected);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
    expect(codes()).toEqual([]);
  });

  it.each([
    ['Count', '1.2'], ['Count', ''], ['Count', '0x10'], ['Count', 'NaN'], ['Count', 'Infinity'],
    ['Weight', ' '], ['Weight', '1e999'], ['Weight', '1,5'], ['Weight', '12tail'],
    ['Accepted', 'yes'], ['Accepted', '1'], ['Code', 'x'.repeat(257)],
  ] as const)('refuses invalid Constant %s = %s without Written', (field, constant) => {
    const h = world({ Field: field, Constant: constant });
    const part = h.mu(); const before = h.store.get(part.id, field); h.enter(part);
    expect(h.store.get(part.id, field)).toBe(before);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    expect(codes()).toContain('mu-data-invalid-constant');
  });

  it('reparses the same Constant for different types on different concrete MUs', () => {
    const h = world({ Field: 'Value', Constant: '12' });
    const fields = (type: MUDataType): MUDataField[] => [{
      Name: 'Value', Type: type, Default: type === 'Text' ? '' : 0, ShowOnLabel: false,
    }];
    const text = h.mu('TextPart', fields('Text')), int = h.mu('IntPart', fields('Int'));
    h.enter(text); h.enter(int);
    expect(h.store.get(text.id, 'Value')).toBe('12');
    expect(h.store.get(int.id, 'Value')).toBe(12);
  });

  it.each(['Count', 'Weight', 'Code'])('writes Counter to %s and advances only on success', field => {
    const h = world({ Source: 'Counter', CounterStart: 7, Field: 'Missing..', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    h.pulse();
    expect(codes()).toContain('mu-data-path');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    h.writer.Field = 'Accepted'; h.writer.reapplyConfig(); h.pulse(); // Counter number cannot become a Bool.
    expect(codes()).toContain('mu-data-type-mismatch');
    h.writer.Field = field; h.writer.reapplyConfig(); h.pulse();
    expect(h.store.get(part.id, field)).toBe(field === 'Code' ? '7' : 7);
    h.pulse();
    expect(h.store.get(part.id, field)).toBe(field === 'Code' ? '8' : 8);
  });

  it('expands every Pattern token, caches its parts and advances only after a valid write', () => {
    const h = world({ Source: 'Pattern', Pattern: '{counter}/SN-{counter}', CounterStart: 0, TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    h.writer.Pattern = 'missing'; h.pulse();
    expect(codes()).toContain('mu-data-invalid-pattern');
    h.writer.Pattern = 'x'.repeat(256) + '{counter}'; h.pulse();
    expect(codes()).toContain('mu-data-type-mismatch');
    h.writer.Pattern = '{counter}/SN-{counter}';
    const split = vi.spyOn(String.prototype, 'split');
    h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe('0/SN-0');
    split.mockClear();
    h.pulse();
    expect(split.mock.calls.filter(args => (args[0] as unknown) === '{counter}')).toHaveLength(0);
    split.mockRestore();
    expect(h.store.get(part.id, 'Code')).toBe('1/SN-1');
  });

  it.each(['Int', 'Float', 'Bool'] as const)('uses only the matching wired Value%s slot', type => {
    const field = type === 'Int' ? 'Count' : type === 'Float' ? 'Weight' : 'Accepted';
    const h = world({ Source: 'Signal', Field: field, TriggerOnEnter: false });
    h.writer.ValueInt = h.valueInt; h.writer.ValueFloat = h.valueFloat; h.writer.ValueBool = h.valueBool;
    const part = h.mu(); h.enter(part); h.pulse();
    expect(h.store.get(part.id, field)).toBe(type === 'Int' ? 17 : type === 'Float' ? 2.75 : true);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
  });

  it.each(['Int', 'Float', 'Bool'] as const)('supports direct Value%s binding and rejects a missing matching slot', type => {
    const field = type === 'Int' ? 'Count' : type === 'Float' ? 'Weight' : 'Accepted';
    const slot = `Value${type}` as const;
    const h = world({ Source: 'Signal', Field: field, TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    slotCommand(h.writer, type === 'Int' ? 'ValueFloat' : 'ValueInt', 99);
    h.pulse();
    expect(codes()).toContain('mu-data-missing-value-signal');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    const value = type === 'Bool' ? false : type === 'Float' ? 4.5 : -3;
    slotCommand(h.writer, slot, value); h.pulse();
    expect(h.store.get(part.id, field)).toBe(value);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
    h.events.emit('simulation-tick-start'); slotNeutralize(h.writer, slot); h.pulse();
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
  });

  it.each(['signal', 'direct'] as const)('writes ValueText including empty text through the %s slot', kind => {
    const h = world({ Source: 'Signal', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    expect(slotDeclared(h.writer, 'ValueText')).toBe('poll');
    if (kind === 'signal') h.writer.ValueText = h.valueText;
    else slotCommand(h.writer, 'ValueText', 'P-0042');
    h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe('P-0042');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
    expect(codes()).toEqual([]); expect(codes()).not.toContain('mu-data-text-signal-unsupported');
    if (kind === 'signal') h.signalStore.createWriter('test:controller', 'component').setByPath(h.valueText, '');
    else slotCommand(h.writer, 'ValueText', '');
    h.pulse(); expect(h.store.get(part.id, 'Code')).toBe('');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
  });

  it.each([
    ['exact ASCII limit', 'x'.repeat(256), 'x'.repeat(256), false],
    ['exact emoji limit', 'x'.repeat(254) + '\uD83D\uDE00', 'x'.repeat(254) + '\uD83D\uDE00', false],
    ['ASCII overflow', 'x'.repeat(257), 'x'.repeat(256), true],
    ['emoji crossing limit', 'x'.repeat(255) + '\uD83D\uDE00', 'x'.repeat(255), true],
    ['emoji before limit', 'x'.repeat(254) + '\uD83D\uDE00x', 'x'.repeat(254) + '\uD83D\uDE00', true],
  ] as const)('clamps ValueText in UTF-16 units and reports truncation: %s', (_label, input, expected, truncated) => {
    const h = world({ Source: 'Signal', ValueText: 'Cell/Text', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    const controller = h.signalStore.createWriter('test:controller', 'component');
    controller.setByPath(h.valueText, input); h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe(expected);
    expect(expected.length).toBeLessThanOrEqual(MU_DATA_MAX_TEXT_LENGTH);
    expect(h.signalStore.getText(h.valueText)).toBe(input);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
    const warnings = getProblems().filter(p => p.code === 'mu-data-text-truncated');
    expect(warnings).toHaveLength(truncated ? 1 : 0);
    if (truncated) expect(warnings[0]).toMatchObject({ severity: 'warning', detail: expect.stringContaining('256 UTF-16 units') });
    expect(codes()).not.toContain('mu-data-text-signal-unsupported');
    h.pulse(); expect(getProblems().filter(p => p.code === 'mu-data-text-truncated')).toHaveLength(truncated ? 1 : 0);
    controller.setByPath(h.valueText, 'short'); h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe('short'); expect(codes()).toEqual([]);
  });

  it.each(['config', 'reset', 'model-clear', 'dispose'] as const)('retires a direct ValueText truncation warning on %s', action => {
    const h = world({ Source: 'Signal', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    slotCommand(h.writer, 'ValueText', 'x'.repeat(255) + '\uD83D\uDE00'); h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe('x'.repeat(255));
    expect(codes()).toContain('mu-data-text-truncated');
    if (action === 'config') h.writer.reapplyConfig();
    else if (action === 'reset') h.events.emit('simulation-reset');
    else if (action === 'model-clear') h.plugin.onModelCleared();
    else h.writer.dispose();
    expect(codes()).toEqual([]);
    if (action === 'dispose') expect(slotDeclared(h.writer, 'ValueText')).toBeNull();
  });

  it('rejects missing ValueText and invalid typed values without fallback or coercion', () => {
    const h = world({ Source: 'Signal', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    slotCommand(h.writer, 'ValueInt', 3); h.pulse();
    expect(codes()).toContain('mu-data-missing-value-signal');
    expect(codes()).not.toContain('mu-data-text-signal-unsupported');
    expect(h.store.get(part.id, 'Code')).toBe('initial');
    slotCommand(h.writer, 'ValueText', 42); h.pulse();
    expect(codes()).toContain('mu-data-type-mismatch');
    expect(h.store.get(part.id, 'Code')).toBe('initial');
    h.writer.Field = 'Count'; h.writer.reapplyConfig(); slotCommand(h.writer, 'ValueInt', 1.5); h.pulse();
    expect(codes()).toContain('mu-data-type-mismatch');
    expect(h.store.get(part.id, 'Count')).toBe(0);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
  });

  it('writes entering B exactly once while A remains occupiedMU', () => {
    const h = world({ Source: 'Pattern' });
    const a = h.mu('A'), b = h.mu('B');
    const changed = vi.fn(); cleanups.push(h.store.onChange(changed));
    h.sensor.checkOverlap([a]);
    expect(h.store.get(a.id, 'Code')).toBe('SN-1');
    changed.mockClear();
    h.sensor.checkOverlap([a, b]);
    for (let i = 0; i < 10; i++) h.sensor.checkOverlap([a, b]);
    expect(h.sensor.occupiedMU).toBe(a);
    expect(h.store.get(a.id, 'Code')).toBe('SN-1');
    expect(h.store.get(b.id, 'Code')).toBe('SN-2');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(b.id, 'Code', 'SN-2', expect.stringContaining('component:MUDataWriter:'));
  });

  it('Signal Trigger targets occupiedMU at the edge, and an empty sensor reports a problem', () => {
    const h = world({ Source: 'Counter', Field: 'Count', TriggerOnEnter: false });
    h.pulse();
    expect(codes()).toContain('mu-data-no-mu');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    const a = h.mu('A'), b = h.mu('B'); h.sensor.checkOverlap([a, b]);
    h.pulse();
    expect(h.store.get(a.id, 'Count')).toBe(1);
    expect(h.store.get(b.id, 'Count')).toBe(0);
  });

  it('publishes Written to its identified signal and direct feedback for exactly one tick', () => {
    const h = world(); const part = h.mu();
    h.events.emit('simulation-tick-start'); h.enter(part);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(true);
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(true);
    expect(h.signalStore.getWriterInventory()).toContainEqual(expect.objectContaining({
      signal: 'Written', writerKind: 'component', writerId: expect.stringContaining('component:MUDataWriter:'),
    }));
    h.events.emit('simulation-tick-start');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(false);
    h.events.emit('simulation-tick-start');
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(false);
  });

  it('initial high and reset/reconnect replays never become rising edges', () => {
    const h = world({ Source: 'Counter', Field: 'Count', CounterStart: 5, TriggerOnEnter: false }, true);
    const part = h.mu(); h.enter(part);
    h.reapply.reapplyAll();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(5);
    h.events.emit('simulation-reset');
    h.reapply.reapplyAll(); h.reapply.reapplyAll();
    h.events.emit('simulation-reset-complete');
    expect(h.store.get(part.id, 'Count')).toBe(5);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    h.store.set(part.id, 'Count', -1, 'test');
    h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(5);
    h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(6);
  });

  it('direct Trigger replay rebases its edge and neutralize/dispose releases registrations', () => {
    const h = world({ Trigger: null, Source: 'Counter', Field: 'Count', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    expect(slotDeclared(h.writer, 'Trigger')).toBe('setter');
    expect(slotEdgeBase(h.writer, 'Trigger')).toBe(true);
    slotCommand(h.writer, 'Trigger', true, { replay: true });
    h.reapply.reapplyAll();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    slotCommand(h.writer, 'Trigger', false); slotCommand(h.writer, 'Trigger', true);
    expect(h.store.get(part.id, 'Count')).toBe(1);
    h.events.emit('simulation-reset'); h.reapply.reapplyAll();
    h.events.emit('simulation-reset-complete');
    expect(h.store.get(part.id, 'Count')).toBe(1);
    slotNeutralize(h.writer, 'Trigger'); slotCommand(h.writer, 'Trigger', true);
    expect(h.store.get(part.id, 'Count')).toBe(1); // Reset restored CounterStart.
    h.writer.dispose();
    expect(h.reapply.size).toBe(0);
    expect(slotDeclared(h.writer, 'Written')).toBeNull();
  });

  it('replay of a silently restored high level rebases a previously low Trigger', () => {
    const h = world({ Source: 'Counter', Field: 'Count', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    h.signalStore.restoreValuesSilently(new Map<string, boolean | number>([
      ['Trigger', true], ['Int', 17], ['Float', 2.75], ['Bool', true], ['Written', false],
    ]));
    h.reapply.reapplyAll();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.signalStore.setByPath(h.trigger, true);
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(1);
  });

  it('takes live CounterStart/Constant/Sensor edits without synthesizing another entry', () => {
    const h = world({ Source: 'Pattern' }); const part = h.mu(); h.enter(part);
    h.writer.CounterStart = 20; h.writer.reapplyConfig();
    h.sensor.checkOverlap([part]);
    expect(h.store.get(part.id, 'Code')).toBe('SN-1');
    h.pulse(); expect(h.store.get(part.id, 'Code')).toBe('SN-20');
    h.writer.Source = 'Constant'; h.writer.Constant = 'edited'; h.writer.reapplyConfig();
    h.pulse(); expect(h.store.get(part.id, 'Code')).toBe('edited');
    h.writer.Sensor = null; h.writer.reapplyConfig(); h.pulse();
    expect(codes()).toContain('mu-data-no-sensor');
    expect(h.store.get(part.id, 'Code')).toBe('edited');
  });

  it('reset occupancy refresh preserves MU defaults and the initial counter', () => {
    const h = world({ Source: 'Pattern' }); const part = h.mu(); h.enter(part);
    expect(h.store.get(part.id, 'Code')).toBe('SN-1');
    h.events.emit('simulation-reset');
    h.store.initialize(part.id, { Fields: FIELDS });
    h.sensor.resetDetection();
    h.sensor.checkOverlap([part]); // The viewer refreshes plant feedback during reset.
    h.reapply.reapplyAll();
    h.events.emit('simulation-reset-complete');
    expect(h.store.get(part.id, 'Code')).toBe('initial');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    h.pulse(); expect(h.store.get(part.id, 'Code')).toBe('SN-1');
  });

  it('publishes unbound Written through the standard feedback slot', () => {
    const h = world({ Written: null }); const part = h.mu(); h.enter(part);
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(true);
    h.events.emit('simulation-tick-start');
    expect(slotFeedbackValue(h.writer, 'Written')).toBe(false);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
  });

  it('reports no sensor (even with a same-node candidate), empty Field and invalid counter/pattern/source', () => {
    const h = world({ Sensor: null, Field: '' });
    expect(codes()).toContain('mu-data-no-sensor');
    expect(codes()).toContain('mu-data-empty-field');
    h.writer.Sensor = h.sensor; h.writer.CounterStart = -1; h.writer.reapplyConfig();
    expect(codes()).toContain('mu-data-invalid-counter');
    const part = h.mu(); h.enter(part);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
    h.writer.Field = 'Count'; h.writer.Source = 'Counter';
    h.writer.CounterStart = 1.5; h.writer.reapplyConfig(); h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.writer.Source = 'Pattern'; h.writer.Pattern = 'no token'; h.writer.reapplyConfig();
    expect(codes()).toContain('mu-data-invalid-pattern');
    (h.writer as unknown as { Source: string }).Source = 'Unknown'; h.pulse();
    expect(codes()).toContain('mu-data-invalid-source');
    h.plugin.onModelCleared();
    expect(codes()).toEqual([]);
  });

  it('ignores ended or removed logical MUs', () => {
    const h = world({ TriggerOnEnter: false }); const part = h.mu(); h.enter(part);
    part.markedForRemoval = true; h.pulse();
    part.markedForRemoval = false; part.logicalLifecycleEnded = true; h.pulse();
    expect(h.store.get(part.id, 'Code')).toBe('initial');
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false);
  });

  it('shares the feature handle, stays inactive in DES/deactivation, and can gate follower ownership', () => {
    const h = world({ Source: 'Counter', Field: 'Count', TriggerOnEnter: false });
    const part = h.mu(); h.enter(part);
    h.state.simulationMode = 'des'; h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.state.simulationMode = 'continuous'; h.writer.isOwner = false; h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.writer.isOwner = true; h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(1);
    h.plugin.onDeactivate(); h.store.initialize(part.id, { Fields: FIELDS }); h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(0);
    h.plugin.onActivate(); h.pulse();
    expect(h.store.get(part.id, 'Count')).toBe(1);
    h.plugin.onModelCleared(); h.pulse(); h.enter(part);
    expect(h.reapply.size).toBe(0);
    expect(codes()).toEqual([]);
  });

  it.each(['Constant', 'Signal', 'Counter'] as const)('10,000 active %s cycles and Written pulse clears allocate no collections', source => {
    const h = world({ Source: source, Field: 'Count', Constant: '17', ValueInt: 'Cell/Int', TriggerOnEnter: false });
    if (source === 'Signal') {
      h.signalStore.setByPath(h.valueInt, 18); h.signalStore.setByPath(h.valueInt, 17);
    }
    const part = h.mu(); h.enter(part); h.pulse(); h.events.emit('simulation-tick-start');
    let writes = 0, pulses = 0, clears = 0, notifications = 0;
    cleanups.push(h.store.onChange(() => writes++));
    cleanups.push(subscribeProblems(() => notifications++));
    const result = measureMUDataHotPath(() => {
      for (let i = 0; i < 10_000; i++) {
        // Constant and Signal alternate two numeric values so every cycle writes.
        if (source === 'Constant') h.writer.Constant = i % 2 === 0 ? '18' : '17';
        if (source === 'Signal') h.signalStore.setByPath(h.valueInt, i % 2 === 0 ? 18 : 17);
        h.pulse();
        if (slotFeedbackValue(h.writer, 'Written') === true) pulses++;
        h.events.emit('simulation-tick-start');
        if (slotFeedbackValue(h.writer, 'Written') === false) clears++;
      }
    });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect(writes).toBe(10_000); expect(pulses).toBe(10_000); expect(clears).toBe(10_000);
    expect(h.store.get(part.id, 'Count')).toBe(source === 'Counter' ? 10_001 : 17);
    expect(h.signalStore.getBoolByPath(h.written)).toBe(false); expect(notifications).toBe(0);
  });

  it('10,000 sensor detections with entry writes and exit listeners allocate no collections', () => {
    const h = world({ Source: 'Counter', Field: 'Count' });
    const a = h.mu('A'), b = h.mu('B');
    const onlyA = [a], both = [a, b];
    let exits = 0, writes = 0, pulses = 0, clears = 0, notifications = 0;
    const onExit = () => exits++;
    h.sensor.addMuExitListener(onExit);
    cleanups.push(() => h.sensor.removeMuExitListener(onExit));
    h.sensor.checkOverlap(onlyA); h.sensor.checkOverlap(both); h.sensor.checkOverlap(onlyA);
    h.events.emit('simulation-tick-start'); exits = 0;
    cleanups.push(h.store.onChange(() => writes++));
    cleanups.push(subscribeProblems(() => notifications++));
    const result = measureMUDataHotPath(() => {
      for (let i = 0; i < 10_000; i++) {
        h.sensor.checkOverlap(both);
        if (slotFeedbackValue(h.writer, 'Written') === true) pulses++;
        h.events.emit('simulation-tick-start');
        if (slotFeedbackValue(h.writer, 'Written') === false) clears++;
        h.sensor.checkOverlap(onlyA);
      }
    });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect(writes).toBe(10_000); expect(exits).toBe(10_000);
    expect(pulses).toBe(10_000); expect(clears).toBe(10_000);
    expect(h.sensor.occupiedMU).toBe(a);
    expect(h.store.get(a.id, 'Count')).toBe(1); expect(h.store.get(b.id, 'Count')).toBe(10_002);
    expect(notifications).toBe(0);
  });

  it('idle fixed ticks do not read/write/format data or notify Problems', () => {
    const h = world({ Source: 'Pattern' });
    const read = vi.spyOn(h.store, 'fields');
    const write = vi.spyOn(h.store, 'set');
    const split = vi.spyOn(String.prototype, 'split');
    const join = vi.spyOn(Array.prototype, 'join');
    let notifications = 0; cleanups.push(subscribeProblems(() => notifications++));
    let allocations = 0;
    for (const name of ['Map', 'Set', 'WeakMap', 'WeakSet'] as const) {
      vi.stubGlobal(name, new Proxy(globalThis[name], {
        construct(target, args, newTarget) {
          allocations++;
          return Reflect.construct(target, args, newTarget);
        },
      }));
    }
    allocations = 0;
    void new Map(); // Positive control: the instrumentation sees constructors.
    const control = allocations;
    split.mockClear(); join.mockClear();
    allocations = 0;
    for (let i = 0; i < 10_000; i++) h.events.emit('simulation-tick-start');
    const tickAllocations = allocations;
    const splits = split.mock.calls.length, joins = join.mock.calls.length;
    vi.unstubAllGlobals();
    split.mockRestore(); join.mockRestore();
    expect(control).toBe(1); expect(tickAllocations).toBe(0);
    expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    expect(splits).toBe(0); expect(joins).toBe(0);
    expect(notifications).toBe(0);
  });

  it('activates on a writer-only GLB and provides the store handle before construction', async () => {
    const { createTestViewer } = await import('./helpers/create-test-viewer');
    const { objectToGlb } = await import('../src/core/import/rv-import-object');
    const { getMUDataHandle } = await import('../src/features/mu-data.body');
    const handle = await createTestViewer('webgl', { desRunner: false });
    cleanups.push(() => handle.dispose());
    const root = new Object3D(); root.name = 'Cell';
    const detector = new Object3D(); detector.name = 'Detector';
    detector.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: {
      center: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 },
    } };
    const node = new Object3D(); node.name = 'Writer';
    node.userData.realvirtual = { MUDataWriter: {
      Sensor: { type: 'ComponentReference', path: 'Cell/Detector', componentType: 'Sensor' },
      Field: 'Code', Source: 'Pattern',
    } };
    root.add(detector, node);
    await handle.viewer.loadModel('writer.glb', { data: await objectToGlb(root) });
    expect(handle.viewer.features.isActive('mu-data')).toBe(true);
    const writer = handle.viewer.registry!.getByPath<RVMUDataWriter>('MUDataWriter', 'Cell/Writer')!;
    const sensor = handle.viewer.registry!.getByPath<RVSensor>('Sensor', 'Cell/Detector')!;
    expect(writer).toBeInstanceOf(RVMUDataWriter);
    expect(writer.Sensor).toBe(sensor);
    const store = getMUDataHandle(handle.viewer)!.store;
    const partNode = new Object3D();
    const part = new RVMovingUnit(partNode, 'source', new Vector3(0.05, 0.05, 0.05));
    store.initialize(part.id, { Fields: FIELDS });
    sensor.checkOverlap([part]);
    expect(store.get(part.id, 'Code')).toBe('SN-1');
    handle.viewer.clearModel();
    expect(store.size).toBe(0);
    expect(codes().filter(code => code?.startsWith('mu-data-'))).toEqual([]);
  }, 60_000);
});

// Numbered instances are built by the editor helper; loading keeps their extras only.
describe('MUDataWriter numbered editor instances', () => {
  it('constructs each extras key through the editor helper and rebinds a resolved reference', () => {
    const h = world();
    const node = h.writer.node;
    const blocks = {
      MUDataWriter: { Field: 'Code', Sensor: null },
      MUDataWriter_2: { Field: 'Code', Sensor: { type: 'ComponentReference', path: 'Missing', componentType: 'Sensor' } },
    };
    node.userData.realvirtual = blocks;
    const own = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.5, 0.5, 0.5)));
    own.UseRaycast = false;
    h.registry.register('Sensor', h.registry.getPathForNode(node)!, own);
    cleanups.push(() => own.dispose());
    const factory = getRegisteredFactories().get('MUDataWriter')!;
    const deps = {
      scene: h.context.scene, registry: h.registry, signalStore: h.signalStore,
      transportManager: new RVTransportManager(), events: h.events, reapply: h.reapply,
    };
    deps.transportManager.scene = h.context.scene;
    const instances = Object.entries(blocks).map(([key, extras]) => {
      const station = constructComponentOnNode(deps, node, key, { ...extras }) as RVMUDataWriter;
      expect(station).toBeInstanceOf(RVMUDataWriter);
      cleanups.push(() => station.dispose());
      expect(station.extrasKey).toBe(key);
      return station;
    });
    const bound = (station: RVMUDataWriter) => (station as unknown as { sensor: RVSensor | null }).sensor;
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
