// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { definePoseSignalsFeature } from '../src/features/pose-signals.register';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { evalRules, type FieldReader } from '../src/core/engine/rv-field-rules';
import { ensureUiMeta, uiMetaOf, uiTypeMetaOf } from '../src/core/engine/rv-ui-meta';
import { poseRef } from './helpers/pose-signals-fixture';
import rvOdt from '../schema/v1/rv-odt.json';

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('public development gate controls the lazy component registration: %s', enabled => {
  vi.stubGlobal('__RV_RELEASED_GATES__', enabled ? ['poseSignals.publish'] : []);
  const features = new FeatureLoader(null);
  definePoseSignalsFeature(features);
  expect(features.statuses()).toEqual(enabled ? [expect.objectContaining({
    id: 'pose-signals', state: 'declared', activation: ['component:PoseSignals'], origin: 'core',
  })] : []);
  expect([...features.pendingAuthorableComponentTypes()]).toEqual(enabled ? ['PoseSignals'] : []);
});

it('schema declares PLC INPUT slots, physical units, canonical enum values and every inspector group', async () => {
  await ensureUiMeta();
  const schema = loadSchemaFromSpec('PoseSignals');
  expect(schema.Active).toMatchObject({ type: 'boolean', default: true });
  expect(schema.Source).toMatchObject({ type: 'componentRef', refTarget: 'node', default: null });
  expect(schema.Reference).toMatchObject({ type: 'componentRef', refTarget: 'node', default: null });
  expect(schema.Frame).toMatchObject({ type: 'enum', default: 'World', enumMap: { World: 'World', Parent: 'Parent', Node: 'Node' } });
  expect(uiMetaOf('PoseSignals', 'Reference')?.visibleWhen).toEqual({ field: 'Frame', eq: 'Node' });
  for (const [slots, unit, group] of [[['X', 'Y', 'Z'], 'mm', 'Position'], [['A', 'B', 'C'], 'deg', 'Orientation']] as const) {
    for (const slot of slots) {
      expect(schema[slot]).toMatchObject({ type: 'componentRef', signal: 'PLCInputFloat', default: null });
      expect(rvOdt.$defs.PoseSignals.properties[slot].description).toContain(unit === 'mm' ? 'physical millimetres' : 'degrees');
      expect(uiMetaOf('PoseSignals', slot)?.group).toBe(group);
    }
  }
  expect(schema.Valid.signal).toBe('PLCInputBool'); expect(uiMetaOf('PoseSignals', 'Valid')?.group).toBe('Status');
});

it('blocks Reference=Source by identity, including equal addresses with different component type labels', async () => {
  await ensureUiMeta(); const rules = uiTypeMetaOf('PoseSignals')!.rules!;
  const values: Record<string, unknown> = { Frame: 'Node', Source: poseRef('#source'), Reference: poseRef('#source', 'UnityEngine.Transform') };
  const read: FieldReader = field => values[field];
  expect(evalRules(rules, read)).toMatchObject([{ severity: 'error', fields: ['Reference', 'Source', 'Frame'] }]);
  values.Reference = poseRef('#other'); expect(evalRules(rules, read)).toEqual([]);
  // Identical address spellings in different storing occurrences are different
  // nodes; the scene-aware reader resolves that provenance before comparing.
  values.Reference = poseRef('#source');
  const outer = {}, inner = {};
  read.referenceIdentity = field => field === 'Source' ? outer : inner;
  expect(evalRules(rules, read)).toEqual([]);
  read.referenceIdentity = () => outer;
  expect(evalRules(rules, read)).toHaveLength(1);
  values.Frame = 'World'; expect(evalRules(rules, read)).toEqual([]);
});
