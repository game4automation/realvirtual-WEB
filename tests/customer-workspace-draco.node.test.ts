// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compressWorkspaceProjects, createDeliveryManifest, loadDeliveryConfigByCustomer, stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { documentCompressionProvenance } from '../scripts/_rv-provenance.mjs';
import { hasDraco, isSigned } from '../scripts/compress-glb.mjs';
import { parseDracoArguments } from '../scripts/lib/rv-publish-draco.mjs';
import { sha256Buffer } from '../scripts/lib/rv-hash.mjs';
import { workspaceFixture } from './helpers/customer-workspace-fixture';
import { publishDracoFixture } from './helpers/publish-draco-fixture';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

async function fixture(compress?: 'on' | 'off', projectCompress?: 'on' | 'off', docCompress?: false) {
  const { core, privateRoot } = workspaceFixture(temporary);
  const raw = await publishDracoFixture();
  const source = join(privateRoot, 'projects', 'acme');
  writeFileSync(join(source, 'models', 'machine.glb'), raw);
  writeFileSync(join(source, 'project.json'), JSON.stringify({
    schemaVersion: 2, id: 'prj_fixture', name: 'Fixture', kind: 'customer',
    settings: { defaultModel: 'models/machine.glb', compress: projectCompress },
    documents: [{ id: 'doc_machine', path: 'models/machine.glb', compress: docCompress, custom: 'preserve', mtimeMs: 1234 }],
  }, null, 2) + '\n');
  writeFileSync(join(core, 'public', 'demo-realvirtual', 'DemoRealvirtualWeb.glb'), raw);
  mkdirSync(join(privateRoot, 'customers'));
  writeFileSync(join(privateRoot, 'customers', 'synthetic.json'), JSON.stringify({
    schemaVersion: 1, customer: 'synthetic', displayName: 'Synthetic fixture', kind: 'development',
    support: 'basic', status: 'active', contacts: [],
    forgejo: { org: 'rv-synthetic', repo: 'rv-project-synthetic', team: 'members', permission: 'write' },
    licensing: { connect: { issuer: 'portal', key: ['LIC', 'ABCD', 'EFGH', 'IJKL'].join('-') } },
    delivery: { channel: 'git-workspace', tier: 'commercial', restrictedFeatures: [], projects: ['acme'],
      connectChannel: 'stable', mirror: null, compress },
  }));
  const delivery = loadDeliveryConfigByCustomer(privateRoot, 'synthetic');
  const stage = () => {
    const staged = stageFilteredSourceTree({ coreRoot: core, privateRoot, projectKey: 'acme', delivery, profile: delivery });
    temporary.push(staged.workspaceRoot);
    return staged;
  };
  return { raw, source, stage, delivery };
}

describe('delivery compression (plan-2469 9.5)', () => {
  it('defaults to byte-identical unsigned GLBs and leaves the manifest and source untouched', async () => {
    const { raw, source, stage } = await fixture();
    const sourceManifest = readFileSync(join(source, 'project.json'));
    const staged = stage();
    const reports = await compressWorkspaceProjects(staged, { thresholdBytes: 1, log: () => {} });
    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) {
      const bytes = readFileSync(join(staged.workspaceRoot, report.path));
      expect(report).toMatchObject({ decision: 'raw', source: 'channel-default', reason: 'channel-default-off',
        dracoBytes: null, rawBytes: bytes.length, rawSha256: sha256Buffer(bytes), sha256: sha256Buffer(bytes), cacheHit: false });
    }
    expect(readFileSync(join(staged.workspaceRoot, 'projects', 'acme', 'models', 'machine.glb'))).toEqual(raw);
    expect(readFileSync(join(staged.workspaceRoot, 'projects', 'demo-realvirtual', 'DemoRealvirtualWeb.glb'))).toEqual(raw);
    expect(readFileSync(join(staged.workspaceRoot, 'projects', 'acme', 'project.json'))).toEqual(sourceManifest);
    expect(readFileSync(join(source, 'project.json'))).toEqual(sourceManifest);
    expect(readFileSync(join(source, 'models', 'machine.glb'))).toEqual(raw);
    expect(isSigned(raw)).toBe(false);
  });

  it('carries register on through delivery, repeats identical bytes/rows/provenance and never signs', async () => {
    const { raw, source, stage, delivery } = await fixture('on', 'off');
    expect(delivery.compress).toBe('on');
    const sourceManifest = readFileSync(join(source, 'project.json'));
    const first = stage();
    const second = stage();
    const options = { thresholdBytes: 1, cacheDir: join(first.workspaceRoot, '.draco-cache'), log: () => {} };
    const reports1 = await compressWorkspaceProjects(first, options);
    const reports2 = await compressWorkspaceProjects(second, options);
    const rel = 'projects/acme/models/machine.glb';
    const bytes = readFileSync(join(first.workspaceRoot, rel));
    expect(hasDraco(bytes)).toBe(true);
    expect(isSigned(bytes)).toBe(false);
    expect(readFileSync(join(second.workspaceRoot, rel))).toEqual(bytes);
    const jsonRel = 'projects/acme/project.json';
    expect(readFileSync(join(second.workspaceRoot, jsonRel))).toEqual(readFileSync(join(first.workspaceRoot, jsonRel)));
    const row = JSON.parse(readFileSync(join(first.workspaceRoot, jsonRel), 'utf8')).documents[0];
    expect(row).toMatchObject({ sha256: sha256Buffer(bytes), sizeBytes: bytes.length, mtimeMs: 1234, custom: 'preserve' });
    const provenance = documentCompressionProvenance(reports1, first.workspaceRoot);
    expect(documentCompressionProvenance(reports2, second.workspaceRoot)).toEqual(provenance);
    expect(provenance.find(row => row.path === rel)).toMatchObject({
      decision: 'draco', source: 'customer', rawSha256: sha256Buffer(raw), sha256: sha256Buffer(bytes),
      settingsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const manifest = createDeliveryManifest({
      core: { commit: 'core' }, privateRepo: { commit: 'private' }, profile: delivery, connect: {},
      viewerVersion: '1.0.0', projectRoot: null, compression: reports1, workspaceRoot: first.workspaceRoot,
    });
    expect(manifest.compression).toEqual(provenance);
    expect(JSON.stringify(provenance)).not.toContain(first.workspaceRoot);
    expect(JSON.stringify(provenance)).not.toContain(delivery.connectLicenseKey);
    expect(readFileSync(join(source, 'project.json'))).toEqual(sourceManifest);
    expect(readFileSync(join(source, 'models', 'machine.glb'))).toEqual(raw);
  }, 60_000);

  it.each([
    { customer: 'on' as const, project: 'on' as const, argv: ['--no-draco'], doc: undefined, source: 'cli', draco: false },
    { customer: 'off' as const, project: 'off' as const, argv: ['--draco'], doc: undefined, source: 'cli', draco: true },
    { customer: 'on' as const, project: 'on' as const, argv: ['--draco'], doc: false as const, source: 'document', draco: false },
    { customer: undefined, project: 'on' as const, argv: [], doc: undefined, source: 'project', draco: true },
  ])('resolves delivery override source=$source, draco=$draco', async (spec) => {
    const { stage, raw } = await fixture(spec.customer, spec.project, spec.doc);
    const staged = stage();
    const reports = await compressWorkspaceProjects(staged, { cli: parseDracoArguments(spec.argv), thresholdBytes: 1, log: () => {} });
    const report = reports.find(row => row.path === 'projects/acme/models/machine.glb');
    expect(report).toMatchObject({ source: spec.source, decision: spec.draco ? 'draco' : 'raw' });
    const bytes = readFileSync(join(staged.workspaceRoot, 'projects/acme/models/machine.glb'));
    expect(hasDraco(bytes)).toBe(spec.draco);
    expect(isSigned(bytes)).toBe(false);
    if (!spec.draco) expect(bytes).toEqual(raw);
  }, 60_000);
});
