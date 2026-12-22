// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Object3D } from 'three';
import { readFileSync } from 'node:fs';
import schema from '../schema/v1/rv-odt.json';
import { getFieldDescriptor, getSchemaDefaults, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { INLINE_SCHEMA_BASELINE } from './fixtures/inline-schemas-baseline';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-tool-seat-inspector-registration';
import { RVToolSeat } from '../src/core/engine/rv-tool-seat';

it('declares every ToolSeat property with standard editor semantics and neutral defaults', () => {
  expect(getSchemaDefaults('ToolSeat')).toEqual({ Robot: null, SignalRelease: null, SignalTake: null, SignalOccupied: null, ToleranceMm: 5 });
  expect(getFieldDescriptor('ToolSeat', 'Robot')).toMatchObject({ type: 'componentRef', refType: 'RobotIK' });
  expect(getFieldDescriptor('ToolSeat', 'ToleranceMm')).toMatchObject({ type: 'number', unit: 'mm', exclusiveMin: 0, max: 100 });
  for (const field of ['SignalRelease', 'SignalTake']) expect(getFieldDescriptor('ToolSeat', field)).toMatchObject({ signal: 'PLCOutputBool' });
  expect(getFieldDescriptor('ToolSeat', 'SignalOccupied')).toMatchObject({ signal: 'PLCInputBool' });
  for (const [type, field] of [['ToolSeat', 'Robot'], ['IKTarget', 'ExpectedTool'], ['IKTarget', 'ToolSeat']])
    expect(fieldRendererRegistry.getRenderer(type, field)).not.toBeNull();
  expect(fieldRendererRegistry.isFieldVisible('IKTarget', 'ToolSeat', { ToolChange: 'None' })).toBe(false);
  expect(fieldRendererRegistry.isFieldVisible('IKTarget', 'ToolSeat', { ToolChange: 'Take' })).toBe(true);
});

it('keeps the intentional IKTarget schema baseline and all bake reference rows in sync', () => {
  const actual = loadSchemaFromSpec('IKTarget');
  // Groups are presentation metadata, added after the frozen schema migration.
  const structural = Object.fromEntries(Object.entries(actual).map(([key, { group: _group, ...field }]) => [key, field]));
  expect(structural).toEqual(INLINE_SCHEMA_BASELINE.IKTarget);
  for (const [component, fields] of [['IKTarget', ['ToolSeat', 'ExpectedTool']], ['ToolSeat', ['Robot', 'SignalRelease', 'SignalTake', 'SignalOccupied']]] as const)
    for (const field of fields) expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component, field, kind: 'ref', bakeTarget: 'merge' });
  expect(schema.$defs.IKTarget.allOf[0].then.properties).toEqual({ Pick: { const: false }, Place: { const: false }, PickAndPlace: { const: false } });
});

it('synchronises the changed Section 7 tables with the normative schema', () => {
  const spec = readFileSync(new URL('../schema/v1/specification.md', import.meta.url), 'utf8');
  for (const name of ['ToolSeat', 'IKTarget'] as const) {
    const section = spec.split(new RegExp(`#### 7[a-g]\\.\\d+[a-z]? ${name}\\s*\\n`))[1]?.split(/\n###/)[0];
    expect(section).toBeDefined();
    const fields = [...section!.matchAll(/^\| `?([A-Za-z]\w*)`? \|/gm)].map(m => m[1]).filter(f => f !== 'Field');
    expect(fields.sort()).toEqual(Object.keys(schema.$defs[name].properties).sort());
  }
});

it('community ToolSeat requests refuse explicitly without a feature', () => {
  const seat = new RVToolSeat(new Object3D());
  // No assigned robot is an invalid configuration; a configured one routes through the stub.
  const robot = { node: new Object3D() };
  seat.Robot = robot as never;
  expect(seat.change(robot as never, 'take')).toEqual({ ok: false, code: 'tool-change-unavailable' });
});
