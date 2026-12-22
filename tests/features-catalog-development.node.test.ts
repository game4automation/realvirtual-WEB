// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFeatureCatalog, type TierManifest } from '../scripts/_workspace-lib.mjs';
import { buildFeaturesJson, serializeFeaturesJson, renderEditionsBlock } from '../scripts/gen-features-json.mjs';
import { readStages } from '../scripts/gen-release-gates.mjs';

const manifest: TierManifest = { path: 'synthetic', defaults: 'commercial', rules: [], registrations: {
  delivered: { adapter: './features/delivered.register', status: 'stable', requires: [], activation: [], sources: [], docs: [] },
  future: { adapter: './features/future.register', status: 'development', requires: [], activation: [], sources: [], docs: [] },
} };
const row = (id: string, ids: string[]) => ({ id, ids, label: id, summary: id, group: 'simulate' });
function build(rows = [row('mixed', ['delivered', 'future'])], source = manifest) {
  return buildFeaturesJson({ catalog: validateFeatureCatalog({ version: 1,
    editions: { community: 'Community', commercial: 'Commercial', demo: 'Demo' },
    groups: [{ id: 'simulate', label: 'Tools' }], rows }), manifest: source, demoDocIds: new Set() });
}
it('omits all-development rows from JSON and README', () => {
  const result = build([row('available', ['delivered']), row('unreleased', ['future'])]);
  expect(result.groups[0].rows.map(r => r.id)).toEqual(['available']);
  expect(serializeFeaturesJson(result)).not.toContain('unreleased');
  expect(renderEditionsBlock(result)).not.toContain('unreleased');
});
it('mixed rows retain only delivered status and no development ids', () => {
  expect(build().groups[0].rows[0].status).toBe('stable');
  expect(serializeFeaturesJson(build())).not.toContain('future');
  const beta = structuredClone(manifest);
  beta.registrations.delivered.status = 'beta';
  expect(build(undefined, beta).groups[0].rows[0].status).toBe('beta');
});
it('still requires a row for development registrations, including hidden rows', () => {
  expect(() => build([row('available', ['delivered'])])).toThrow(/future.*not assigned/);
  expect(build([row('available', ['delivered']), { ...row('hidden', ['future']), public: false } as ReturnType<typeof row>]).groups[0].rows).toHaveLength(1);
});
it('keeps delivered-only output byte-identical to a mixed row with the same presentation', () => {
  const delivered = structuredClone(manifest);
  delete delivered.registrations.future;
  const expected = build([row('mixed', ['delivered'])], delivered);
  expect(serializeFeaturesJson(build())).toBe(serializeFeaturesJson(expected));
  expect(renderEditionsBlock(build())).toBe(renderEditionsBlock(expected));
});
const root = mkdtempSync(join(tmpdir(), 'rv-stages-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const gates = join(root, 'gates.json');
const privateManifest = join(root, 'manifest.json');
writeFileSync(gates, JSON.stringify({ version: 1, baseline: ['test.beta', 'test.stable'], transitions: [], gates: {
  'test.future': { stage: 'development' },
  'test.beta': { stage: 'beta', since: '2026-11-27', approvedBy: 'thomas' },
  'test.stable': { stage: 'stable', since: '2026-11-27', approvedBy: 'thomas' },
} }));
writeFileSync(privateManifest, JSON.stringify({ registrations: { ...manifest.registrations, testing: { status: 'beta' } } }));
it.each(['customer', 'community', 'demo', 'unknown'])('%s stages expose only beta gates', audience => {
  expect(readStages(audience, gates, privateManifest)).toEqual({ 'test.beta': 'beta' });
});
it.each(['dev', 'beta'])('%s stages include gates and nonstable registrations', audience => {
  expect(readStages(audience, gates, privateManifest)).toEqual({ 'test.future': 'development', 'test.beta': 'beta', 'test.stable': 'stable', future: 'development', testing: 'beta' });
});
it('works without a private tree', () => {
  expect(readStages('dev', gates, join(root, 'missing.json'))).toHaveProperty('test.future', 'development');
});

