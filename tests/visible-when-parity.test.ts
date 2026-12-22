// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import '../src/features/primitive.body';
import { PRIMITIVE_SCHEMA, PRIMITIVE_SHAPES, PRIMITIVE_AXES, PRIMITIVE_SNAPS } from '../src/core/engine/rv-primitive';
import { ensureUiMeta, uiMetaOf } from '../src/core/engine/rv-ui-meta';
import { evalCondition, validateUiMeta } from '../src/core/engine/rv-field-rules';
import { makeEffectiveReader, visibleWhen } from '../src/core/hmi/rv-field-visibility';

// Frozen from the legacy predicate over all 160 control combinations before its removal.
const expectedVisible: Record<string, readonly string[]> = {
  "Box/Up/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Box/Up/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Box/Length/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Box/Length/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Box/Width/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Box/Width/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Plate/Up/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Plate/Up/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Plate/Length/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Plate/Length/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Plate/Width/None": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "GeometryHash"],
  "Plate/Width/FlowX": ["Shape", "Length", "Width", "Height", "Pivot", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cylinder/Up/None": ["Shape", "Height", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cylinder/Up/FlowX": ["Shape", "Height", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cylinder/Length/None": ["Shape", "Length", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cylinder/Length/FlowX": ["Shape", "Length", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cylinder/Width/None": ["Shape", "Width", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cylinder/Width/FlowX": ["Shape", "Width", "Diameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Tube/Up/None": ["Shape", "Height", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Tube/Up/FlowX": ["Shape", "Height", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Tube/Length/None": ["Shape", "Length", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Tube/Length/FlowX": ["Shape", "Length", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Tube/Width/None": ["Shape", "Width", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Tube/Width/FlowX": ["Shape", "Width", "Diameter", "WallThickness", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Sphere/Up/None": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Sphere/Up/FlowX": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Sphere/Length/None": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Sphere/Length/FlowX": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Sphere/Width/None": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Sphere/Width/FlowX": ["Shape", "Diameter", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cone/Up/None": ["Shape", "Height", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cone/Up/FlowX": ["Shape", "Height", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cone/Length/None": ["Shape", "Length", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cone/Length/FlowX": ["Shape", "Length", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
  "Cone/Width/None": ["Shape", "Width", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "GeometryHash"],
  "Cone/Width/FlowX": ["Shape", "Width", "Diameter", "TopDiameter", "Axis", "Pivot", "Segments", "Snaps", "SnapTypeId", "GeometryHash"],
};

const fields = Object.keys(PRIMITIVE_SCHEMA);
describe('Primitive visibility data parity', () => {
  it('matches every field across every shape, axis and snap combination, including omitted controls', async () => {
    await ensureUiMeta();
    const meta = Object.fromEntries(fields.map(field => [field, uiMetaOf('Primitive', field) ?? {}]));
    expect(validateUiMeta('Primitive', meta, undefined, new Set(fields))).toEqual([]);
    for (const Shape of [...PRIMITIVE_SHAPES, undefined, null])
      for (const Axis of [...PRIMITIVE_AXES, undefined, null])
        for (const Snaps of [...PRIMITIVE_SNAPS, undefined, null]) {
          const data = Object.fromEntries(Object.entries({ Shape, Axis, Snaps }).filter(([, value]) => value !== undefined));
          const read = makeEffectiveReader('Primitive', data);
          const visible = expectedVisible[[read('Shape'), read('Axis'), read('Snaps')].join('/')];
          for (const field of fields) {
            const condition = uiMetaOf('Primitive', field)?.visibleWhen;
            const expected = visible.includes(field);
            expect(condition ? evalCondition(condition, read) : true,
              JSON.stringify({ field, data })).toBe(expected);
            expect(visibleWhen('Primitive', field, data)).toBe(expected);
          }
        }
  });

  it('the inspector reader hides and reveals representative rows for numbered instances', async () => {
    await ensureUiMeta();
    expect(visibleWhen('Primitive_2', 'WallThickness', { Shape: 'Box' })).toBe(false);
    expect(visibleWhen('Primitive_2', 'WallThickness', { Shape: 'Tube' })).toBe(true);
    expect(visibleWhen('Primitive', 'SnapTypeId', {})).toBe(false);
    expect(visibleWhen('Primitive', 'SnapTypeId', { Snaps: 'FlowX' })).toBe(true);
  });
});

describe('Drive visibility data parity', () => {
  // Drive.cs declares ShowIf("UseLimits") on all three fields.
  it.each(['LowerLimit', 'UpperLimit', 'JumpToLowerLimitOnUpperLimit'])('%s follows UseLimits, including omitted controls and numbered instances', async field => {
    await ensureUiMeta();
    expect(uiMetaOf('Drive', field)?.visibleWhen).toEqual({ field: 'UseLimits', eq: true });
    for (const type of ['Drive', 'Drive_2']) {
      for (const data of [{}, { UseLimits: false }, { UseLimits: null }, { UseLimits: true }]) {
        expect(visibleWhen(type, field, data)).toBe(data.UseLimits === true);
      }
      expect(visibleWhen(type, 'UseLimits', {})).toBe(true);
    }
  });
});
