// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { validateBlueprint, blueprintHashResources, type Blueprint, type BlueprintLimits } from '../src/core/engine/rv-parametric-blueprint';
import { blueprintLabelLayout, type BlueprintLabel } from '../src/core/engine/rv-blueprint-label-contract';
import { canonicalJSON, computeInputHash } from '../src/core/engine/rv-parametric-hash';
import { blueprintLampValidator, defaultComponentValidator } from '../src/core/engine/rv-parametric-assembly';
import { eagerGraph, REPO_ROOT } from './helpers/static-import-graph';

const label: BlueprintLabel = { face: '+z', kind: 'text', value: 'Part A', sizeMm: 5 };
const blueprint = (change: object = {}): Blueprint => ({ version: 1,
  parts: [{ name: 'Body', positionMm: [0,0,0], labels: [label], ...change }],
  ops: [{ op: 'box', into: 'Body', dimsMm: { x: 10, y: 20, z: 30 } }] });

it('accepts and deep-copies labels and the Lamp declaration', () => {
  const raw = blueprint({ lamp: { signal: 'Power', onMaterial: 'Lens' } });
  const checked = validateBlueprint(raw);
  expect(checked).toEqual({ blueprint: raw });
  if ('blueprint' in checked) {
    expect(checked.blueprint.parts[0].labels![0]).not.toBe(label);
    expect(checked.blueprint.parts[0].lamp).not.toBe(raw.parts[0].lamp);
  }
});

it.each([
  { labels: {} }, { labels: [{ ...label, face: 'front' }] }, { labels: [{ ...label, kind: 'url' }] },
  { labels: [{ ...label, value: '' }] }, { labels: [{ ...label, value: 12 }] },
  { labels: [{ ...label, sizeMm: NaN }] }, { labels: [{ ...label, extra: true }] },
  { labels: [{ ...label, kind: 'barcode', value: 'é' }] },
  { labels: [{ ...label, kind: 'datamatrix', value: '\n' }] },
  { lamp: {} }, { lamp: { signal: 'Power', onMaterial: 1 } },
  { lamp: { signal: 'Power', onMaterial: 'Lens', SignalLampOn: 'signal/path' } },
  { role: 'collider' },
])('rejects malformed Phase 3 fields %#', change => {
  expect(validateBlueprint(blueprint(change))).toHaveProperty('error.code', 'blueprint-invalid');
});

it.each([
  ['maxLabelsPerPart', 0], ['maxLabels', 0], ['maxLabelValueLength', 3],
  ['minLabelSizeMm', 6], ['maxLabelSizeMm', 4], ['maxLabelTexturePixels', 10], ['maxTexturePixels', 10],
] as [keyof BlueprintLimits, number][])('%s refuses without truncation', (key, value) => {
  const raw = blueprint(), before = canonicalJSON(raw);
  expect(validateBlueprint(raw, { [key]: value })).toHaveProperty('error.code', 'blueprint-limit');
  expect(canonicalJSON(raw)).toBe(before);
});

it('counts copied labels and pixels, rejects oversized DataMatrix, and protects labelled/Lamp merge targets', () => {
  const raw = blueprint(); raw.ops.push({ op: 'arrayLinear', target: 'Body', count: 2, stepMm: [10,0,0] });
  expect(validateBlueprint(raw, { maxLabels: 2 })).toHaveProperty('error.code', 'blueprint-limit');
  expect(validateBlueprint(raw, { maxTexturePixels: blueprintLabelLayout(label).pixels * 3 - 1 })).toHaveProperty('error.code', 'blueprint-limit');
  expect(validateBlueprint(blueprint({ labels: [{ ...label, kind: 'datamatrix', value: 'A'.repeat(45) }] })))
    .toHaveProperty('error.code', 'blueprint-limit');
  for (const change of [{}, { labels: [], lamp: { signal: 'Power', onMaterial: 'Lens' } }]) {
    const bp = blueprint(change); bp.parts.push({ name: 'Other', positionMm: [0,0,0] });
    for (const into of ['Body', 'Other']) {
      bp.ops = [{ op: 'merge', into, from: [into === 'Body' ? 'Other' : 'Body'] }];
      expect(validateBlueprint(bp)).toHaveProperty('error.code', 'blueprint-invalid');
    }
  }
});

it('allows only the blueprint-created empty Lamp slot; the ordinary validator stays narrow', () => {
  expect(blueprintLampValidator({ SignalLampOn: null, LampOn: false })).toBeNull();
  expect(blueprintLampValidator({ SignalLampOn: 'Power' })).toMatch(/empty/);
  expect(blueprintLampValidator({ SignalLampOn: { type: 'ComponentReference', address: '#power' } })).toMatch(/empty/);
  expect(blueprintLampValidator({ SignalLampOn: null, SingalLampFlashing: null })).toMatch(/signal slot/);
  expect(defaultComponentValidator('Lamp', { SignalLampOn: null })).toMatch(/signal slot/);
  expect(defaultComponentValidator('Anything', {})).toMatch(/unknown/);
});

it('hashes every encoder version only for label families, leaving existing blueprint hashes byte-identical', async () => {
  const input = { ApiVersion: 1, CodeHash: 'code', Values: {}, PartsHash: 'parts' };
  const old = { ExecutorVersion: 3, GeometryFactoryVersion: null, Materials: [] };
  expect(canonicalJSON(blueprintHashResources([]))).toBe(canonicalJSON(old));
  expect(await computeInputHash({ ...input, Blueprint: blueprintHashResources([]) }))
    .toBe(await computeInputHash({ ...input, Blueprint: old }));
  const resources = blueprintHashResources([], true), baseline = await computeInputHash({ ...input, Blueprint: resources });
  for (const key of ['GlyphSet', 'Code128', 'DataMatrix'] as const) {
    expect(await computeInputHash({ ...input, Blueprint: { ...resources, Labels: { ...resources.Labels!, [key]: 'next' } } })).not.toBe(baseline);
  }
  expect(baseline).not.toBe(await computeInputHash({ ...input, Blueprint: old }));
});

it('keeps every changed implementation and version string outside the static startup graph', () => {
  const graph = eagerGraph(resolve(REPO_ROOT, 'src/main.ts'));
  for (const path of [
    'src/core/engine/rv-parametric-blueprint.ts', 'src/core/engine/rv-blueprint-label-contract.ts',
    'src/core/engine/rv-parametric-hash.ts', 'src/core/engine/rv-parametric-family.ts',
    'src/core/engine/rv-parametric-assembly.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-executor.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-labels.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-report.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-commands.ts',
  ]) expect(graph.has(resolve(REPO_ROOT, path)), path).toBe(false);
});
