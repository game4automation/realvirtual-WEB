// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { bakeTargetOf, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { Group } from 'three';
import { pickableReferenceFields, referenceCandidateForNode } from '../src/core/hmi/rv-reference-field';
import { evalCondition } from '../src/core/engine/rv-field-rules';

const read = (file: string) => JSON.parse(readFileSync(new URL('../schema/v1/' + file, import.meta.url), 'utf8'));
const odt = read('rv-odt.json');
const descriptions = read('rv-odt.descriptions.json');
const schema = loadSchemaFromSpec('SignalDisplay');

describe('SignalDisplay schema', () => {
  it('keeps the inspector groups in Signal, Row, Panel order', () => {
    const ui = read('rv-odt.ui.json');
    expect(Object.keys(schema).map(key => [key, ui['$defs/SignalDisplay/properties/' + key]?.group])).toEqual([
      ['Mode', 'Signal'], ['Exclude', 'Signal'],
      ['Value', 'Signal'], ['Reference', 'Signal'],
      ['Label', 'Row'], ['Order', 'Row'], ['Format', 'Row'], ['States', 'Row'], ['InHeader', 'Row'],
      ['Offset', 'Panel'], ['Anchor', 'Panel'], ['LineStyle', 'Panel'], ['DetailDistance', 'Panel'], ['AlwaysVisibleInCritical', 'Panel'], ['MaxDistance', 'Panel'],
    ]);
  });

  it('loads legacy rows as Single and seeds new displays as Collect', () => {
    expect(schema.Mode).toMatchObject({ type: 'enum', default: 'Single', authoringDefault: 'Collect' });
    expect(read('components/SignalDisplay.json').$ref).toBe('../rv-odt.json#/$defs/SignalDisplay');
    expect(odt.components.SignalDisplay.$ref).toBe('#/$defs/SignalDisplay');
    const fields = odt.$defs.SignalDisplay.properties;
    expect(Object.fromEntries(Object.keys(fields).map(key => [key, fields[key].default]))).toEqual({
      Mode: 'Single', Exclude: [],
      Label: '', Order: 0, Value: null, Reference: null, Format: '', States: '',
      InHeader: false, Offset: { x: 0, y: 0, z: 0 }, Anchor: null, LineStyle: 'Vertical', DetailDistance: 15000, MaxDistance: 60000, AlwaysVisibleInCritical: false,
    });
    for (const key of Object.keys(fields)) {
      expect(descriptions['$defs/SignalDisplay/properties/' + key]).toBeTruthy();
    }
    for (const key of ['Label', 'Format', 'States']) expect(schema[key].type).toBe('string');
    expect(descriptions['$defs/SignalDisplay/properties/Format']).toContain('{reftext}');
    expect(descriptions['$defs/SignalDisplay/properties/States']).toContain('double-quoted');
    expect(schema.Order).toMatchObject({ type: 'number', integer: true });
    expect(schema.Offset).toMatchObject({ type: 'vector3', unityCoords: true });
    expect(fields.Offset.unit).toBe('mm');
    expect(fields.LineStyle.enum).toEqual(['Vertical', 'Direct']);
    expect(schema.LineStyle).toMatchObject({
      type: 'enum', default: 'Vertical', enumMap: { Vertical: 'Vertical', Direct: 'Direct' },
    });
    expect(schema.InHeader.type).toBe('boolean');
    expect(schema.AlwaysVisibleInCritical).toMatchObject({ type: 'boolean', default: false });
    expect(schema.DetailDistance).toMatchObject({ type: 'number', unit: 'mm', min: 0 });
    expect(schema.MaxDistance).toMatchObject({ type: 'number', unit: 'mm', min: 0 });
  });

  it('keeps the panel fields in both modes and ignores stale Order in Collect', () => {
    expect(schema.Anchor).toMatchObject({ type: 'componentRef', refTarget: 'node' });
    expect(bakeTargetOf(schema.Anchor)).toBe('merge');
    const ui = read('rv-odt.ui.json');
    const fields = (Mode: string, Order: number) => Object.keys(schema).filter(field => {
      const rule = ui['$defs/SignalDisplay/properties/' + field]?.visibleWhen;
      return !rule || evalCondition(rule, name => name === 'Mode' ? Mode : Order);
    });
    const panel = ['Offset', 'Anchor', 'LineStyle', 'DetailDistance', 'AlwaysVisibleInCritical', 'MaxDistance'];
    expect(fields('Collect', 7)).toEqual(['Mode', 'Exclude', ...panel]);
    expect(fields('Single', 0)).toEqual(['Mode', 'Value', 'Reference', 'Label', 'Order', 'Format', 'States', 'InHeader', ...panel]);
    expect(fields('Single', 7)).not.toContain('Anchor');
  });

  it('offers exactly the eight PLC signal types in the Exclude list picker', () => {
    expect(schema.Exclude).toMatchObject({ type: 'componentRefArray', default: [], refSignalTypes: schema.Value.refSignalTypes });
    expect(odt.$defs.SignalDisplay.properties.Exclude.bakeTarget).toBe('merge');
    expect(bakeTargetOf(schema.Exclude)).toBe('merge');
    const picker = pickableReferenceFields('SignalDisplay').find(p => p.field === 'Exclude')!;
    expect(picker).toMatchObject({ array: true, target: { kind: 'signal', signalTypes: schema.Value.refSignalTypes } });
    const root = new Group(), signal = new Group();
    root.name = 'Cell';
    signal.name = 'Candidate';
    root.add(signal);
    for (const type of schema.Value.refSignalTypes!) {
      signal.userData.realvirtual = { [type]: {} };
      expect(referenceCandidateForNode(signal, picker.target, root).candidate?.componentType).toBe(type);
    }
    signal.userData.realvirtual = { Drive: {} };
    expect(referenceCandidateForNode(signal, picker.target, root).candidate).toBeNull();
  });

  it.each(['Value', 'Reference'])('uses a multi-type observational picker for %s', key => {
    expect(schema[key].type).toBe('componentRef');
    expect(bakeTargetOf(schema[key])).toBe('merge');
    expect(schema[key].refSignalTypes).toEqual([
      'PLCInputBool', 'PLCOutputBool', 'PLCInputInt', 'PLCOutputInt', 'PLCInputFloat', 'PLCOutputFloat',
      'PLCInputText', 'PLCOutputText',
    ]);
    expect(schema[key].signal).toBeUndefined();
  });
});
