// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2396 phase 1: inspector presentation of MUDataWriter / BarcodeReader - Field choice with the
 * declared MUData names (an unknown stored name stays), Constant as number / switch / text by the
 * target type, visibility by Source, the "Sensor on this node" placeholder.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RVMUDataWriter, MUDataWriterRuntime, installMUDataWriterRuntime,
  uninstallMUDataWriterRuntime, parseConstant, validateConstant } from '../src/core/engine/rv-mu-data-writer';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import type { MUDataType } from '../src/core/engine/rv-mu-data-types';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { AABB } from '../src/core/engine/rv-aabb';
import { Vector3 } from 'three';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import '../src/core/engine/rv-barcode-reader';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import {
  declaredMUDataFields, muDataStationFieldVisible, registerMUDataFieldRenderers, SENSOR_PLACEHOLDER,
} from '../src/core/hmi/rv-mu-data-field-renderers';

afterEach(cleanup);

function model(): Group {
  const root = new Group();
  const template = new Object3D(); root.add(template);
  template.userData.realvirtual = { MUData: { Fields: [
    { Name: 'Variant', Type: 'Int', Default: 0, ShowOnLabel: true },
    { Name: 'Accepted', Type: 'Bool', Default: false, ShowOnLabel: false },
    { Name: 'Weight', Type: 'Float', Default: 0, ShowOnLabel: false },
    { Name: 'Code', Type: 'Text', Default: '', ShowOnLabel: false },
  ] } };
  return root;
}

function renderSection(componentType: string, data: Record<string, unknown>) {
  const viewer = { currentModelRoot: model() } as never;
  render(<ComponentSection
    nodePath="Cell/Station" componentType={componentType} data={data} overriddenFields={new Set()}
    consumedOnly={true} onFieldEdit={vi.fn()} onFieldReset={() => {}}
    onResetComponent={() => {}} viewer={viewer} signalStore={null}
  />);
}

/** Exercise the public sensor-entry path and the real store, including refused writes. */
function writerResult(type: MUDataType, constant: string) {
  const node = new Object3D();
  const registry = new NodeRegistry(); registry.registerNode('Station', node);
  const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.5, 0.5, 0.5)));
  sensor.UseRaycast = false;
  registry.register('Sensor', 'Station', sensor);
  const events = {};
  const store = new MUDataStore();
  const runtime = new MUDataWriterRuntime({ store, active: true });
  installMUDataWriterRuntime(events, runtime);
  const writer = new RVMUDataWriter(node);
  Object.assign(writer, { Sensor: sensor, Field: 'Value', Constant: constant, TriggerOnEnter: true });
  const part = new RVMovingUnit(new Object3D(), 'source', new Vector3(0.05, 0.05, 0.05));
  store.initialize(part.id, { Fields: [{ Name: 'Value', Type: type, ShowOnLabel: false }] });
  try {
    writer.init({ registry, signalStore: new SignalStore(), events } as unknown as ComponentContext);
    sensor.checkOverlap([part]);
    const result = store.get(part.id, 'Value');
    expect(getProblems().some(p => p.code === 'mu-data-invalid-constant')).toBe(parseConstant(constant, type) === undefined);
    return result;
  } finally {
    writer.dispose(); sensor.dispose(); uninstallMUDataWriterRuntime(events, runtime); resetProblemsForTests();
  }
}

describe('MU data station inspector (plan-2396)', () => {
  it.each([
    ['Accepted', 'invalid-bool', 'invalid-bool'],
    ['Accepted', 5, '5'],
    ['Code', { legacy: true }, '{"legacy":true}'],
    ['Code', ['legacy'], '["legacy"]'],
  ])('preserves an invalid stored Constant for %s: %j', (field, value, raw) => {
    registerMUDataFieldRenderers();
    const edit = vi.fn();
    render(<ComponentSection nodePath="Cell/Station" componentType="MUDataWriter"
      data={{ Field: field, Source: 'Constant', Constant: value }} overriddenFields={new Set()}
      consumedOnly onFieldEdit={edit} onFieldReset={() => {}} onResetComponent={() => {}}
      viewer={{ currentModelRoot: model() } as never} signalStore={null} />);
    expect((screen.getByLabelText('Constant') as HTMLInputElement).value).toBe(raw);
    expect(screen.getByText(field === 'Accepted' && typeof value === 'string' ? /Bool constants/ : /Stored value/)).toBeTruthy();
    fireEvent.blur(screen.getByLabelText('Constant'));
    expect(edit).not.toHaveBeenCalled();
    if (field === 'Accepted') {
      fireEvent.change(screen.getByLabelText('Constant'), { target: { value: 'still-invalid' } });
      fireEvent.blur(screen.getByLabelText('Constant'));
      expect(edit).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText('Constant'), { target: { value: 'true' } });
      fireEvent.blur(screen.getByLabelText('Constant'));
      expect(edit).toHaveBeenCalled();
      expect(edit.mock.calls.at(-1)?.slice(-1)).toEqual(['true']);
    }
  });

  it('shows a missing Bool without writing', () => {
    const constant = undefined;
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: 'Accepted', Source: 'Constant', Constant: constant });
    expect((screen.getByLabelText('Constant') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['', '   ', 'invalid-bool'])('shows the rejected Bool raw value %j and its runtime error', constant => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: 'Accepted', Source: 'Constant', Constant: constant });
    expect((screen.getByLabelText('Constant') as HTMLInputElement).value).toBe(constant);
    expect(screen.getByText(validateConstant(constant, 'Bool')!)).toBeTruthy();
    expect(writerResult('Bool', constant)).toBeUndefined();
  });

  it.each([
    ['Int', '0x10', undefined], ['Int', '1e3', 1000], ['Int', '12.5', undefined],
    ['Int', '+5', 5], ['Int', ' 7 ', 7],
    ['Float', '12.5', 12.5], ['Float', '1e3', 1000], ['Float', '0x10', undefined],
  ] as const)('validates %s repair %j exactly like the writer', (type, draft, expected) => {
    registerMUDataFieldRenderers();
    const edit = vi.fn();
    render(<ComponentSection nodePath="Cell/Station" componentType="MUDataWriter"
      data={{ Field: type === 'Int' ? 'Variant' : 'Weight', Source: 'Constant', Constant: false }}
      overriddenFields={new Set()} consumedOnly onFieldEdit={edit} onFieldReset={() => {}}
      onResetComponent={() => {}} viewer={{ currentModelRoot: model() } as never} signalStore={null} />);
    const input = screen.getByLabelText('Constant');
    fireEvent.change(input, { target: { value: draft } });
    const parsed = parseConstant(draft, type);
    expect(parsed).toBe(expected);
    expect(writerResult(type, draft)).toBe(parsed);
    const error = validateConstant(draft, type);
    if (error) expect(screen.getByText(error)).toBeTruthy();
    fireEvent.blur(input);
    expect(edit).toHaveBeenCalledTimes(parsed === undefined ? 0 : 1);
    if (parsed !== undefined) expect(edit.mock.calls[0].at(-1)).toBe(draft);
  });

  it.each(['component-field-changed', 'layout-content-added'])('refreshes declarations on %s and releases listeners', event => {
    registerMUDataFieldRenderers();
    const root = model();
    const listeners = new Map<string, Set<() => void>>();
    const viewer = { currentModelRoot: root, on: (name: string, fn: () => void) => {
      const bucket = listeners.get(name) ?? new Set(); listeners.set(name, bucket); bucket.add(fn);
      return () => bucket.delete(fn);
    } };
    const view = render(<ComponentSection nodePath="Cell/Station" componentType="MUDataWriter"
      data={{ Field: 'Variant', Source: 'Constant', Constant: 'true' }} overriddenFields={new Set()}
      consumedOnly onFieldEdit={vi.fn()} onFieldReset={() => {}} onResetComponent={() => {}}
      viewer={viewer as never} signalStore={null} />);
    act(() => {
      root.children[0].userData.realvirtual.MUData.Fields = [{ Name: 'Variant', Type: 'Bool' }, { Name: 'NewField', Type: 'Text' }];
      listeners.get(event)?.forEach(fn => fn());
    });
    expect((screen.getByLabelText('Constant') as HTMLInputElement).type).toBe('checkbox');
    expect([...document.querySelectorAll('datalist option')].map(o => o.getAttribute('value'))).toEqual(['NewField', 'Variant']);
    view.unmount();
    expect([...listeners.values()].every(bucket => bucket.size === 0)).toBe(true);
  });

  it.each([
    ['MUDataWriter', 'Variant', 'Value', 'Int'],
    ['BarcodeReader', 'Weight', 'Data', 'Float'],
    ['MUDataWriter', 'Unknown', 'Value', null],
    ['BarcodeReader', 'Unknown', 'Data', null],
  ])('filters standard slots for %s targeting %s', (component, field, prefix, target) => {
    registerMUDataFieldRenderers();
    renderSection(component!, { Field: field, Source: 'Signal' });
    for (const type of ['Text', 'Int', 'Float', 'Bool']) {
      expect(!!screen.queryByText(`${prefix}${type}`)).toBe(!target || target === type);
    }
  });

  it('keeps a bound mismatching slot visible', () => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: 'Variant', Source: 'Constant', ValueBool: { $ref: 'Cell/Signal' } });
    expect(screen.getByText('ValueBool')).toBeTruthy();
  });

  it('collects declared field names with their types', () => {
    const fields = declaredMUDataFields(model());
    expect([...fields.entries()].sort()).toEqual([['Accepted', 'Bool'], ['Code', 'Text'], ['Variant', 'Int'], ['Weight', 'Float']]);
    expect(declaredMUDataFields(null).size).toBe(0);
  });

  it('visibility depends on Source and leaves other fields alone', () => {
    expect(muDataStationFieldVisible('Constant', { Source: 'Constant' })).toBe(true);
    expect(muDataStationFieldVisible('Constant', { Source: 'Counter' })).toBe(false);
    expect(muDataStationFieldVisible('Pattern', { Source: 'Pattern' })).toBe(true);
    expect(muDataStationFieldVisible('CounterStart', { Source: 'Constant' })).toBe(false);
    expect(muDataStationFieldVisible('CounterStart', { Source: 'Counter' })).toBe(true);
    expect(muDataStationFieldVisible('ValueText', { Source: 'Signal' })).toBe(true);
    expect(muDataStationFieldVisible('ValueText', { Source: 'Constant' })).toBe(false);
    expect(muDataStationFieldVisible('Field', { Source: 'Counter' })).toBe(true);
  });

  it('offers the declared names for Field and keeps an unknown stored name', () => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: 'Legacy', Source: 'Constant', Constant: '' });
    const options = [...document.querySelectorAll('datalist option')].map(o => o.getAttribute('value'));
    expect(options).toEqual(['Accepted', 'Code', 'Variant', 'Weight']);
    expect((screen.getByLabelText('Field') as HTMLInputElement).value).toBe('Legacy');
  });

  it.each([
    ['Variant', '7'],
    ['Accepted', 'true'],
    ['Code', 'abc'],
  ])('Constant for target field %s follows the declared type', (field, constant) => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: field, Source: 'Constant', Constant: constant });
    const editor = screen.getByLabelText('Constant') as HTMLInputElement;
    if (field === 'Accepted') {
      expect(editor.type).toBe('checkbox');
      expect(editor.checked).toBe(true);
    } else {
      expect(editor.type).not.toBe('checkbox');
      expect(editor.value).toBe(constant);
    }
  });

  it('hides Constant when Source is Counter and shows CounterStart', () => {
    registerMUDataFieldRenderers();
    renderSection('MUDataWriter', { Field: 'Variant', Source: 'Counter', Constant: '', CounterStart: 1 });
    expect(screen.queryByLabelText('Constant')).toBeNull();
    // plan-2446: the row shows the readable name; CounterStart stays the field identifier.
    expect(screen.getByText('Counter start')).toBeTruthy();
  });

  it('shows the placeholder at an empty Sensor reference', async () => {
    registerMUDataFieldRenderers();
    renderSection('BarcodeReader', { Field: 'Variant', Sensor: null });
    expect(await screen.findByText(SENSOR_PLACEHOLDER, undefined, { timeout: 5000 })).toBeTruthy();
  });
});
