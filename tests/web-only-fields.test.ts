// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
// Slot introspection reads registered schemas, not the raw specification.
import '../src/core/engine/rv-drive-follow-position';
import '../src/core/engine/rv-ik-path';
import { WEB_ONLY_FIELDS } from '../src/core/engine/web-only-fields-audit';
import { getRawOdtDef, getSignalSlotFields, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { BooleanEditor, FieldEditor } from '../src/core/hmi/rv-field-editors';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-ik-path-field-renderer';

// No comprehensive machine-readable Unity export field inventory exists in
// this repo. rv-ODT and the inline baseline include web additions already.
// Guard the registry -> schema/editor direction rather than treating either
// of those as a Unity-only allow-list (component-model Golden Rule 9).
describe('web-only field declarations', () => {
  it('registers Grip.MaxPickCount with the nearest-only WEB default and a bounded integer editor', () => {
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Grip' && entry.field === 'MaxPickCount'))
      .toMatchObject({ type: 'integer', unit: 'pcs', default: 1, since: '6.8.3' });
    expect(loadSchemaFromSpec('Grip').MaxPickCount)
      .toMatchObject({ type: 'number', integer: true, min: 1, max: 64, step: 1, default: 1, unit: 'pcs' });
  });

  it('has unique, PascalCase entries with matching schema type/default/unit and a standard editor', () => {
    const names = new Set<string>();
    for (const entry of WEB_ONLY_FIELDS) {
      const name = `${entry.component}.${entry.field}`;
      expect(names.has(name)).toBe(false);
      names.add(name);
      expect(entry.field).toMatch(/^[A-Z][A-Za-z0-9]*$/);
      expect(entry.since).toMatch(/^\d+\.\d+\.\d+$/);
      const descriptor = loadSchemaFromSpec(entry.component)[entry.field];
      expect(descriptor).toBeDefined();
      // The registry maps a schema string enum to its own 'enum' field type.
      // Schema arrays map to the registry's 'json' descriptor type.
      const schemaType = descriptor.type === 'json' && entry.type === 'array' ? 'array'
        : descriptor.integer ? 'integer' : descriptor.type === 'enum' ? 'string' : descriptor.type;
      expect(schemaType, name).toBe(entry.type);
      expect(descriptor.default).toEqual(entry.default);
      const unit = entry.type === 'vector3' ? getRawOdtDef(entry.component)?.properties?.[entry.field]?.unit : descriptor.unit;
      expect(unit ?? null, name).toBe(entry.unit);
      expect(descriptor.readonly).not.toBe(true);
      if (entry.component === 'RobotIK' && entry.field === 'HomeJoints') {
        // This numeric array uses a registered tuple renderer with the shared number editors.
        expect(fieldRendererRegistry.getRenderer(entry.component, entry.field), name).toBeTruthy();
        expect(fieldRendererRegistry.isValueEditor(entry.component, entry.field), name).toBe(true);
        continue;
      }
      if (entry.type === 'componentRef') {
        expect(descriptor.signal, name).toBe(entry.signal);
        if (!entry.signal) {
          expect(descriptor.refType, name).toBe(entry.refType);
          expect(getSignalSlotFields(entry.component).some(slot => slot.field === entry.field), name).toBe(false);
          continue; // Ordinary references use the standard reference picker.
        }
        expect(getSignalSlotFields(entry.component), name).toContainEqual(expect.objectContaining({
          field: entry.field,
          signal: entry.signal,
          direction: entry.signal?.startsWith('PLCOutput') ? 'plcOutput' : 'plcInput',
        }));
        // The actual standard slot rows are covered by inspector-empty-slot-rows.
        // Signal references must never be sent through FieldEditor.
        continue;
      }
      const editor = FieldEditor({ value: entry.default, onChange() {}, fieldType: descriptor.type as 'enum' | 'boolean' | 'string' | 'number' | 'vector3',
        fieldName: entry.field, editable: true,
        min: descriptor.min, max: descriptor.max, step: descriptor.step, integer: descriptor.integer,
        options: descriptor.enumMap ? Object.keys(descriptor.enumMap) : undefined });
      expect(editor, name).toBeTruthy();
      if (entry.type === 'boolean') expect(editor?.type).toBe(BooleanEditor);
      if (entry.type === 'integer') {
        expect(editor?.props).toMatchObject(entry.field === 'MaxLength'
          ? { min: 0, max: 4096, step: 1, integer: true }
          : entry.field === 'MaxPickCount' ? { min: 1, max: 64, step: 1, integer: true }
            : { min: 0, step: 1, integer: true });
      }
    }
  });

  it('does not register SceneSettings.fixedTimeStepHz: SceneSettings is no Unity-mirrored component (plan-2330 V5)', () => {
    expect(WEB_ONLY_FIELDS.some(entry => entry.component === 'SceneSettings')).toBe(false);
    // It is still a complete schema property with a standard editor (component-model 3).
    const d = loadSchemaFromSpec('SceneSettings').fixedTimeStepHz;
    expect(d).toMatchObject({ type: 'number', unit: 'Hz', default: 60, options: [60, 100, 250, 500, 1000] });
    expect(FieldEditor({ value: 60, onChange() {}, fieldType: 'number', fieldName: 'fixedTimeStepHz', editable: true,
      unit: 'Hz', numberOptions: d.options })).toBeTruthy();
  });

  it('does not register Movable rotation fields: Movable is no Unity-mirrored component', () => {
    expect(WEB_ONLY_FIELDS.some(entry => entry.component === 'Movable')).toBe(false);
    expect(loadSchemaFromSpec('Movable').Rotate).toMatchObject({ type: 'enum', default: 'none' });
    expect(loadSchemaFromSpec('Movable').SnapDeg).toMatchObject({ type: 'number', default: 0, min: 0, unit: 'deg' });
  });

  it('keeps PreciseTiming additive and disabled by default', () => {
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Sensor' && entry.field === 'PreciseTiming'))
      .toMatchObject({ type: 'boolean', unit: null, default: false });
  });

  it('keeps HideVisuals additive with a standard boolean editor and no unit', () => {
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Source' && entry.field === 'HideVisuals'))
      .toMatchObject({ type: 'boolean', unit: null, default: false });
    expect(loadSchemaFromSpec('Source').HideVisuals).toMatchObject({ type: 'boolean', default: false });
  });
});
