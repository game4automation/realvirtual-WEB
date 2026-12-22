// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import schema from '../schema/v1/rv-odt.json';
import { WEB_ONLY_FIELDS } from '../src/core/engine/web-only-fields-audit';
import { webOnlyComponents, webOnlyFieldsOf } from '../src/core/engine/web-only-fields';

type Property = { type?: string | string[]; $ref?: string; signal?: string; refType?: string | string[]; default?: unknown; enum?: unknown[] };
const definitions = schema.$defs as Record<string, { properties?: Record<string, Property> }>;

/** Explicit, source-reviewed allowlist, NOT inferred from the web schema.
 * Source: Packages/io.realvirtual.professional/Runtime/IK/RobotIK.cs.
 * Export eligibility: Runtime/AssetManager/private/realvirtualExportPlugin.cs,
 * Reflection field loop: public instance fields without HideInInspector,
 * or fields marked SerializeField (including inherited fields).
 *
 * OPEN (plan-2305): no portable complete Unity-export inventory or schema
 * provenance exists. Export uses reflection, null omission and type-dependent
 * serialization; a text scan or sample GLB cannot certify all mirrored fields.
 * This guard covers registry/schema consistency and the explicitly audited
 * component below. Extend this allowlist from export evidence, never by copying
 * new schema fields. All other Unity-mirrored components remain unaudited.
 */
const UNITY_EXPORT_FIELDS_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  // plan-2520 schema rows, all public fields of Packages/io.realvirtual.professional/Runtime/IK/RobotIK.cs:
  // :57 `public Drive[] Axis`, :58 `public GameObject TCP`, :102 `public Vector3 ToolOffset`,
  // :103-104 `public double a1, a2, b, c1, c2, c3, c4` (Unity exports public fields).
  RobotIK: ['WristType', 'ElbowInUnityX', 'DrawGizmos', 'Axis', 'TCP', 'ToolOffset', 'a1', 'a2', 'b', 'c1', 'c2', 'c3', 'c4'],
  // plan-2480: Packages/io.realvirtual.starter/Runtime/Modules/Signs/Sign.cs ([SerializeField]
  // SignIndex, SignName; public Size), seen exported in public/library/PalletHandling/PalletScanner.glb.
  Sign: ['SignIndex', 'SignName', 'Size'],
};

describe('additive web-only fields (component-model rule 9)', () => {
  it.each(['PLCOutputBool', 'PLCInputBool', 'PLCOutputFloat', 'PLCInputFloat',
    'PLCOutputInt', 'PLCInputInt', 'PLCOutputText', 'PLCInputText'])('declares display-only strings on %s', component => {
    expect(webOnlyFieldsOf(component)).toEqual([
      'Global', ...(component.endsWith('Text') ? ['MaxLength'] : []), 'Unit', 'Format',
    ]);
    for (const field of ['Unit', 'Format']) {
      expect(WEB_ONLY_FIELDS.find(e => e.component === component && e.field === field))
        .toMatchObject({ type: 'string', default: '', unit: null, plan: 'plan-2793' });
      expect(definitions[component].properties?.[field]).toMatchObject({ type: 'string', default: '' });
    }
  });

  it('excludes Movable from Unity exceptions while keeping its complete rotation schema', () => {
    expect(webOnlyFieldsOf('Movable')).toEqual([]);
    expect(WEB_ONLY_FIELDS.some(entry => entry.component === 'Movable')).toBe(false);
    expect(definitions.Movable.properties?.Rotate).toMatchObject({ type: 'string', enum: ['none', 'Y', 'XYZ'], default: 'none' });
    expect(definitions.Movable.properties?.SnapDeg).toMatchObject({ type: 'number', default: 0, minimum: 0, unit: 'deg' });
  });
  it('registers Grip.MaxPickCount in the runtime list and audit with the existing WEB default', () => {
    expect(webOnlyFieldsOf('Grip')).toEqual(['MaxPickCount']);
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Grip' && entry.field === 'MaxPickCount'))
      .toMatchObject({ type: 'integer', unit: 'pcs', default: 1, plan: 'plan-2512' });
    expect(definitions.Grip.properties?.MaxPickCount)
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 64, default: 1, unit: 'pcs' });
  });

  it('the runtime names (startup bundle) equal the audit registry, order included', () => {
    const components = [...new Set(WEB_ONLY_FIELDS.map(entry => entry.component))].sort();
    expect([...webOnlyComponents()].sort()).toEqual(components);
    for (const component of components) {
      expect(webOnlyFieldsOf(component), component).toEqual(WEB_ONLY_FIELDS.filter(entry => entry.component === component).map(entry => entry.field));
    }
    expect(webOnlyFieldsOf('Drive')).toEqual([]);
  });

  it('registers Source.HideVisuals as a unitless, opt-in boolean', () => {
    expect(webOnlyFieldsOf('Source')).toEqual(['ArrivalDistribution', 'HideVisuals', 'RandomLateral', 'LateralRange', 'RandomRotation', 'RotationRange', 'RandomSeed']); // plan-2435 adds the arrival distribution, plan-2491 the random placement
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Source' && entry.field === 'HideVisuals'))
      .toMatchObject({ type: 'boolean', unit: null, default: false });
    expect(definitions.Source.properties?.HideVisuals).toMatchObject({ type: 'boolean', default: false });
  });

  it('registers Sign.SizeMm as the one web field of Sign, in mm, with the Unity default (plan-2480 C2)', () => {
    expect(webOnlyFieldsOf('Sign')).toEqual(['SizeMm']);
    expect(WEB_ONLY_FIELDS.find(entry => entry.component === 'Sign' && entry.field === 'SizeMm'))
      .toMatchObject({ type: 'number', unit: 'mm', default: 500, plan: 'plan-2480' });
    expect(definitions.Sign.properties?.SizeMm).toMatchObject({ type: 'number', default: 500 });
    // The Unity field stays in the schema as a read-only migration source without an inspector row.
    expect(definitions.Sign.properties?.Size).toMatchObject({ type: 'number' });
    expect(Object.prototype.hasOwnProperty.call(definitions.Sign.properties?.Size, 'default')).toBe(false);
    expect(Object.keys(definitions.Sign.properties ?? {})).not.toContain('GeometryHash');
  });

  it('every registry entry exists in the schema with matching type and default', () => {
    const seen = new Set<string>();
    for (const entry of WEB_ONLY_FIELDS) {
      const name = `${entry.component}.${entry.field}`;
      expect(seen.has(name), `${name}: duplicate registration`).toBe(false);
      seen.add(name);
      expect(entry.field, name).toMatch(/^[A-Z][A-Za-z0-9]*$/);
      expect(entry.reason.trim(), name).not.toBe('');
      expect(entry.plan, name).toMatch(/^plan-\d+/);
      const property = definitions[entry.component]?.properties?.[entry.field];
      expect(property, name).toBeDefined();
      if (entry.type === 'componentRef') {
        expect(property!.$ref, name).toBe('#/$defs/ComponentReference');
        expect(property!.signal, name).toBe(entry.signal);
        if (entry.signal) expect(entry.signal, name).toMatch(/^PLC(Input|Output)(Bool|Float|Int)$/);
        else {
          expect(entry.refType, name).toBeTruthy();
          expect(property!.refType, name).toBe(entry.refType);
        }
      } else if (entry.type === 'vector3') {
        expect(property!.$ref, name).toBe('#/$defs/Vector3');
      } else {
        expect(property!.type, name).toBe(entry.type);
        expect(entry.signal, name).toBeUndefined();
      }
      expect(Object.prototype.hasOwnProperty.call(property, 'default'), name).toBe(true);
      expect(property!.default, name).toEqual(entry.default);
      if (property!.enum) expect(property!.enum, name).toContain(entry.default);
    }
  });

  it('audited mirrored components have no fields outside Unity export or the registry', () => {
    for (const [component, exportedFields] of Object.entries(UNITY_EXPORT_FIELDS_ALLOWLIST)) {
      const properties = definitions[component]?.properties;
      expect(properties, component).toBeDefined();
      for (const field of Object.keys(properties!)) {
        const registered = WEB_ONLY_FIELDS.some(entry => entry.component === component && entry.field === field);
        expect(exportedFields.includes(field) || registered, `${component}.${field}: no Unity-export evidence or web-only registration`).toBe(true);
      }
      for (const field of exportedFields) {
        expect(WEB_ONLY_FIELDS.some(entry => entry.component === component && entry.field === field),
          `${component}.${field}: a Unity field cannot be registered as web-only`).toBe(false);
      }
    }
  });
});
