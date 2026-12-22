// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  generateCustomerPrivatePlugins,
  loadTierManifest,
  resolveTier,
  stageFilteredSourceTree,
} from '../scripts/_workspace-lib.mjs';
import { DEPLOY_DOCUMENT_SCRIPT_FILES } from './helpers/workspace-deploy-documents';

const privateRoot = resolve('../realvirtual-WebViewer-Private~');
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

describe('customer source tier gate', () => {
  it.each(['core', 'commercial'] as const)('delivers live document verification and declarations in the %s tier', (tier) => {
    const root = mkdtempSync(join(tmpdir(), 'rv-tier-document-'));
    temporary.push(root);
    const coreRoot = join(root, 'core');
    const privateRoot = join(root, 'private');
    mkdirSync(join(privateRoot, 'src'), { recursive: true });
    writeFileSync(join(privateRoot, 'package.json'), '{"name":"fixture-private","version":"1.0.0"}');
    writeFileSync(join(privateRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"name":"fixture-private","version":"1.0.0"}}}');
    // plan-2659: exercise the production staging filter with the authoritative AML rules.
    const amlFiles = ['aml-import.body.ts', 'aml-attributes.register.ts', 'aml-attributes.body.ts'];
    const actual = JSON.parse(readFileSync(resolve('../realvirtual-WebViewer-Private~/tier-manifest.json'), 'utf8'));
    writeFileSync(join(privateRoot, 'tier-manifest.json'), JSON.stringify({
      defaults: 'commercial', rules: actual.rules.filter((rule: { path: string }) => rule.path.includes('/aml-')),
      registrations: {},
    }));
    mkdirSync(join(privateRoot, 'src/features'), { recursive: true });
    for (const name of [...amlFiles, 'fixture-commercial.ts']) writeFileSync(join(privateRoot, 'src/features', name), 'export {};');
    for (const [rel, bytes] of [
      ['src/entry.ts', 'export {};'], ['public/settings.json', '{}'],
      ['tsconfig.json', '{"compilerOptions":{"paths":{}}}'],
      ['recipes/kinematize-cad-import.md', '# Recipe fixture'],
      ...DEPLOY_DOCUMENT_SCRIPT_FILES.map(rel => [rel, readFileSync(resolve(__dirname, '..', rel), 'utf8')]),
    ]) {
      mkdirSync(dirname(join(coreRoot, rel)), { recursive: true });
      writeFileSync(join(coreRoot, rel), bytes);
    }
    const staged = stageFilteredSourceTree({ coreRoot, privateRoot, profile: { tier, restrictedFeatures: [] },
      workspaceFiles: false, includePublicDemoContent: true });
    temporary.push(staged.workspaceRoot);
    if (tier === 'commercial') {
      const privateOutput = join(staged.workspaceRoot, 'realvirtual-web-pro');
      for (const name of amlFiles) expect(existsSync(join(privateOutput, 'src/features', name)), name).toBe(false);
      expect(existsSync(join(privateOutput, 'src/features/fixture-commercial.ts'))).toBe(true);
    }
    for (const rel of DEPLOY_DOCUMENT_SCRIPT_FILES) {
      expect(readFileSync(join(staged.coreRoot, rel), 'utf8')).toBe(readFileSync(join(coreRoot, rel), 'utf8'));
    }
  });

  it('loads the authoritative manifest and assigns commercial by default', () => {
    const manifest = loadTierManifest(privateRoot);
    // Phase 2b run 3 flipped the default: everything private is commercial unless a rule
    // says otherwise, so a brand-new private module ships instead of being silently held back.
    expect(resolveTier(manifest, 'src/unlisted-module.ts').tier).toBe('commercial');
    // The CAD importers and the IK solver are part of the commercial standard since
    // plan-434 Phase 2b; `restricted` is reserved for per-customer joint developments.
    expect(resolveTier(manifest, 'src/plugins/step-import/index.ts').tier).toBe('commercial');
    expect(resolveTier(manifest, 'src/plugins/import-providers/jt-import-provider.tsx').tier).toBe('commercial');
    // plan-2629: the SolidWorks / Parasolid / NX provider and its compiled rv-xt modules are
    // commercial like JT (tier-boundary 1, 4) — xt-import beta since 12.12. (Thomas, 6.11.1); IGES and Inventor stay development.
    expect(resolveTier(manifest, 'src/plugins/import-providers/xt-import-provider.tsx').tier).toBe('commercial');
    expect(resolveTier(manifest, 'src/plugins/import-providers/iges-import-provider.ts').tier).toBe('commercial');
    expect(manifest.registrations['iges-import']).toMatchObject({ status: 'development', activation: ['mode:editor', 'command:import.open'] });
    expect(resolveTier(manifest, 'src/plugins/import-providers/rv_xt_sw.wasm').tier).toBe('commercial');
    expect(manifest.registrations['xt-import']).toMatchObject({ status: 'beta', activation: ['mode:editor', 'command:import.open'] });
    expect(resolveTier(manifest, 'src/plugins/import-providers/inventor-import-provider.ts').tier).toBe('commercial');
    expect(resolveTier(manifest, 'src/plugins/import-providers/rv_xt_inv.wasm').tier).toBe('commercial');
    expect(manifest.registrations['inventor-import']).toMatchObject({ status: 'development', activation: ['mode:editor', 'command:import.open'] });
    // The two restricted features keep their explicit rules.
    expect(resolveTier(manifest, 'src/render-backends/omniverse-backend.ts').tier).toBe('restricted');
    expect(resolveTier(manifest, 'src/render-backends/omniverse-backend.ts').feature).toBe('omniverse');
    expect(resolveTier(manifest, 'src/plugins/agents/agent-plugin.tsx').tier).toBe('restricted');
    // The internal aggregate entry points stay behind: they import everything and would
    // reach the customer as dead code with dangling imports.
    expect(resolveTier(manifest, 'src/plugins/import-providers/register-import-providers.ts').tier).toBe('internal');
    expect(resolveTier(manifest, 'src/internal-plugins.ts').tier).toBe('internal');
    expect(resolveTier(manifest, 'src/private-plugins.ts').tier).toBe('internal');
  });

  it('generates the importer adapters from the commercial tier alone', () => {
    const manifest = loadTierManifest(privateRoot);
    // No entitlement any more: the importers are commercial, so an empty
    // `restrictedFeatures` list must still produce every importer adapter.
    const source = generateCustomerPrivatePlugins(manifest, {
      tier: 'commercial',
      restrictedFeatures: [],
    });
    for (const feature of ['step-import', 'jt-import', 'usd-import', 'onshape-import', 'asset-manager-import']) {
      expect(source).toContain(`features/${feature}.register`);
    }
    expect(source).not.toContain('internal-plugins');
  });

  it('rejects overlapping and unsafe rules', () => {
    const root = mkdtempSync(join(tmpdir(), 'rv-tier-test-'));
    temporary.push(root);
    writeFileSync(join(root, 'tier-manifest.json'), JSON.stringify({
      defaults: 'internal',
      rules: [
        { path: 'src/plugins/**', tier: 'commercial' },
        { path: 'src/plugins/step/**', tier: 'restricted', feature: 'step' },
      ],
      registrations: { step: { adapter: '../escape', requires: [] } },
    }));
    expect(() => loadTierManifest(root)).toThrow();
  });

  it('generates every commercial adapter and never imports internal-plugins', () => {
    const manifest = loadTierManifest(privateRoot);
    const source = generateCustomerPrivatePlugins(manifest, {
      tier: 'commercial', restrictedFeatures: [],
    });
    for (const feature of [
      'diagnostics', 'step-import', 'jt-import', 'fbx-import', 'ik-solver',
      // Since the default flip these adapters carry no rule at all and inherit `commercial`.
      'kinematic-mechanism', 'machining', 'plc', 'physics', 'feature-matrix',
    ]) {
      expect(source).toContain(`features/${feature}.register`);
    }
    // plan-680 §9.10: DES ships with the core in every tier; no private adapter is generated.
    expect(source).not.toContain('features/des.register');
    // Restricted and unassigned: the two per-customer features stay out of a delivery
    // whose `restrictedFeatures` list is empty.
    expect(source).not.toContain('features/agents.register');
    expect(source).not.toContain('features/omniverse.register');
    expect(source).not.toContain('internal-plugins');
    expect(readFileSync(join(privateRoot, 'tier-manifest.json'), 'utf8')).toContain('"defaults": "commercial"');
  });

  it('rejects an unknown registration status', () => {
    const root = mkdtempSync(join(tmpdir(), 'rv-tier-status-'));
    temporary.push(root);
    const manifest = {
      defaults: 'internal',
      rules: [{ path: 'src/features/x.register.ts', tier: 'commercial', feature: 'x' }],
      registrations: { x: { adapter: './features/x.register', status: 'invalid' } },
    };
    writeFileSync(join(root, 'tier-manifest.json'), JSON.stringify(manifest));
    expect(() => loadTierManifest(root)).toThrow(/status/);

    manifest.registrations.x.status = 'beta';
    writeFileSync(join(root, 'tier-manifest.json'), JSON.stringify(manifest));
    expect(loadTierManifest(root).registrations.x.status).toBe('beta');
  });
});
