import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { seedWorkspacePublishSources } from './helpers/workspace-publish-fixture';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { resolveAudience } from '../scripts/lib/rv-audience.mjs';
import { stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { workspaceFixture } from './helpers/customer-workspace-fixture';
const temporary: string[] = [];

function seed(core: string) {
  seedWorkspacePublishSources(core);
  writeFileSync(join(core, 'release-gates.json'), readFileSync('release-gates.json'));
}

function runNode(core: string, script: string, audience = 'dev') {
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: core, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, RV_AUDIENCE: audience, RV_WEB_DEPLOY_ENV: '' },
  });
}

it('binds dev to the module location and checks each gate independently, even on direct import', () => {
  const { core } = workspaceFixture(temporary);
  seed(core);
  symlinkSync(resolve('node_modules'), join(core, 'node_modules'), 'junction');
  const check = `
    import { publishAudience, publishGateOpen } from './scripts/lib/rv-publish-audience.mjs';
    import { parsePublishArguments } from './scripts/publish-project.mjs';
    process.chdir('..');
    const parse = args => { try { parsePublishArguments(args); return true; } catch { return false; } };
    console.log(JSON.stringify([publishAudience(), parse(['--init', '--project', 'Line']),
      parse(['--unpublish', '--dry-run', '--code', 'a'.repeat(32)]), publishGateOpen('hosting.partnerPurge')]));
  `;
  const result = () => JSON.parse(runNode(core, check));
  expect(result()).toEqual(['customer', false, false, false]);
  mkdirSync(join(core, '../realvirtual-web-pro/src'), { recursive: true });
  expect(result()).toEqual(['customer', false, false, false]);
  const gateFile = join(core, 'release-gates.json');
  const data = JSON.parse(readFileSync(gateFile, 'utf8'));
  mkdirSync(join(core, '../realvirtual-WebViewer-Private~/src'), { recursive: true });
  expect(result()).toEqual(['dev', true, true, true]);
  for (const [i, id] of ['hosting.partnerInit', 'hosting.unpublish', 'hosting.partnerPurge'].entries()) {
    const copy = structuredClone(data);
    delete copy.gates[id];
    writeFileSync(gateFile, JSON.stringify(copy));
    expect(result()).toEqual(['dev', i !== 0, i !== 1, i !== 2]);
  }
  // Exercise the real read-only transport against a fixture register and fake responses.
  writeFileSync(join(core, 'scripts/_rv-customers.mjs'), `
    export const listCustomers = () => [{ publishing: { target: 'partner-zone', storageZone: 'rv-partner-fixture' } }];
    export const resolvePartnerPublishing = customer => customer.publishing;
  `);
  writeFileSync(gateFile, JSON.stringify(data));
  runNode(core, `
    import assert from 'node:assert/strict';
    import { main } from './scripts/publish-project.mjs';
    const env = { BUNNY_STORAGE_ZONE: 'rv-partner-fixture', BUNNY_STORAGE_KEY: 'test' };
    const code = 'a'.repeat(32);
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push([url, options.method, options.redirect]);
      return { status: 200, redirected: true, json: async () => [] };
    };
    await assert.rejects(main(['--unpublish', '--dry-run', '--code', code], { env }), /listing failed/);
    assert.deepEqual(calls, [['https://storage.bunnycdn.com/rv-partner-fixture/' + code + '/', 'GET', 'error']]);
  `);
  writeFileSync(gateFile, '{');
  expect(result()).toEqual(['dev', false, false, false]);
  rmSync(gateFile);
  expect(result()).toEqual(['dev', false, false, false]);
}, 30000);

it.each(['customer', 'partner', 'pro', 'demo', 'hosted', 'community', 'connect', 'beta', 'unknown'])(
  'keeps the original help and ordinary offline-tested publish in %s', channel => {
    const { core, privateRoot, delivery } = workspaceFixture(temporary);
    seed(core);
    const demo = channel === 'demo';
    const hosted = channel === 'hosted';
    const connect = channel === 'connect';
    if (connect) for (const file of ['rag.zip', 'project-config.json']) writeFileSync(join(core, file), '{}');
    const stage = channel === 'community' ? { coreRoot: core, workspaceRoot: resolve(core, '..') } : stageFilteredSourceTree({
      coreRoot: core, privateRoot, projectKey: demo ? null : 'acme', delivery: demo ? null : delivery, profile: delivery,
      audience: channel === 'beta' ? 'beta' : 'customer', workspaceFiles: !demo && !hosted,
      includePublicDemoContent: demo, hostedExtensions: hosted, connectArtifacts: connect ? core : undefined,
    });
    if (stage.coreRoot !== core) temporary.push(stage.workspaceRoot);
    expect(existsSync(join(stage.workspaceRoot, 'realvirtual-WebViewer-Private~/src'))).toBe(false);
    if (channel !== 'community') {
      expect(readFileSync(join(stage.coreRoot, 'scripts/lib/rv-publish-audience.mjs'), 'utf8')).toContain('const CHECKOUT = null;');
      // Even if extracted beside another developer's private checkout.
      mkdirSync(join(stage.workspaceRoot, 'realvirtual-WebViewer-Private~/src'), { recursive: true });
    }
    symlinkSync(resolve('node_modules'), join(stage.coreRoot, 'node_modules'), 'junction');
    const file = join(stage.coreRoot, 'release-gates.json');
    const gates = JSON.parse(readFileSync(file, 'utf8'));
    for (const id of ['hosting.partnerInit', 'hosting.unpublish']) {
      gates.gates[id] = { stage: 'beta', since: '2026-12-13', approvedBy: 'thomas' };
      gates.transitions.push({ id, from: 'development', to: 'beta', date: '2026-12-13', approvedBy: 'thomas' });
    }
    writeFileSync(file, JSON.stringify(gates));
    const result = runNode(stage.coreRoot, `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
      import { main } from './scripts/publish-project.mjs';
      import { previewUnpublish } from './scripts/lib/rv-unpublish.mjs';
      import { publishAudience } from './scripts/lib/rv-publish-audience.mjs';
      assert.equal(publishAudience(), 'customer');
      let output = '';
      console.log = line => output += line + '\\n';
      await main(['--help']);
      assert.equal(createHash('sha256').update(output).digest('hex'), '0ebbc1b7779aa3b863c08532b1cf86603c0b558ca4f4f077b41f062ae5594d7a');
      const env = { PROJECTS_DIR: 'sample', BUNNY_STORAGE_ZONE: 'rv-partner-fixture', BUNNY_STORAGE_KEY: 'test' };
      mkdirSync('sample/Line', { recursive: true });
      const path = 'sample/Line/project.json';
      const original = JSON.stringify({ name: 'Line', documents: [] });
      writeFileSync(path, original);
      let requests = 0;
      globalThis.fetch = () => { requests++; throw Error('offline'); };
      await assert.rejects(main(['--init', '--project', 'Line'], { env }), /unavailable/);
      assert.equal(readFileSync(path, 'utf8'), original);
      await assert.rejects(main(['--unpublish', '--dry-run', '--project', 'Line'], { env }), /unavailable/);
      await assert.rejects(previewUnpublish({}), /unavailable/);
      writeFileSync(path, JSON.stringify({ name: 'Line', documents: [], code: 'festo', kind: 'customer' }));
      mkdirSync('dist', { recursive: true });
      writeFileSync('dist/index.html', '<html><head></head></html>');
      const uploaded = [];
      const client = { listRecursive: async () => [], purge: async () => true, putFile: async (_, name) => uploaded.push(name) };
      await main(['--project', 'Line', '--no-build', '--force'], { env, client });
      assert(uploaded.includes('festo/p/project.json'));
      assert.equal(requests, 0);
    `, ['beta', 'unknown', 'demo', 'community'].includes(channel) ? channel : 'dev');
    expect(result).toBe('');
  }, 30000);

afterEach(() => temporary.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })));
it('resolves audiences explicitly and defaults safely', () => {
 expect(resolveAudience({ command: 'serve' })).toBe('customer');
 expect(resolveAudience({ command: 'serve', isCanonicalCheckout: true })).toBe('dev');
 expect(resolveAudience({ command: 'build', isCanonicalCheckout: true })).toBe('customer');
 expect(resolveAudience({ fixed: 'customer', env: { RV_AUDIENCE: 'dev' }, command: 'serve', isCanonicalCheckout: true })).toBe('customer');
 expect(resolveAudience({ env: { RV_AUDIENCE: 'unknown' }, command: 'serve', isCanonicalCheckout: true })).toBe('customer');
 expect(resolveAudience({ env: { RV_AUDIENCE: 'beta' } })).toBe('beta');
});
it('bakes customer into the delivered vite config', () => {
 const f = workspaceFixture(temporary);
 // Use the real configuration to exercise its audience resolver calls.
 writeFileSync(join(f.core, 'vite.config.ts'), readFileSync('vite.config.ts', 'utf8'));
 const staged = stageFilteredSourceTree({ coreRoot: f.core, privateRoot: f.privateRoot, projectKey: 'acme', delivery: f.delivery, profile: f.delivery, audience: 'customer' });
 temporary.push(staged.workspaceRoot);
 expect(readFileSync(join(staged.coreRoot, 'vite.config.ts'), 'utf8')).toContain("resolveAudience({ fixed: 'customer', env:");
});
