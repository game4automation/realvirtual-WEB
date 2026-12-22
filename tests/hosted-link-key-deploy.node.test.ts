// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectLocalFiles, generateHostedSettings, hostedForcedUploadRels,
  selectFilesToUpload, stageHostedProject,
} from '../scripts/_bunny-lib.mjs';
import {
  assertCustomerInvariants, isHostedFragment, loadCustomer, redactHostedSecrets,
  redactRegisterSecrets, resolveHostedEncryption, resolveHostedSecrets,
  recordHostedFragment, rotateHostedFragment,
} from '../scripts/_rv-customers.mjs';
import { detectPublishedMode, prepareHostedDeployment, printHostedLink } from '../scripts/bunny-deploy.mjs';
// @ts-expect-error Plain Node module intentionally has no declarations.
import { decryptEnvelope, decryptGlb, decryptGlbLinkKey, deriveLinkKey, parseEnvelopeHeader, PROBE_PLAINTEXT } from '../scripts/lib/rv-crypto.mjs';

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  temporary.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true }));
});
const secret = () => randomBytes(32).toString('base64url');
const baseUrl = 'https://example.invalid/project/';
function temp() {
  const root = mkdtempSync(join(tmpdir(), 'rv-link-key-deploy-'));
  temporary.push(root);
  return root;
}
function put(root: string, rel: string, value: string | Buffer) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function entry(hosted: Record<string, unknown> = {}): any {
  return {
    schemaVersion: 1, customer: 'fixture', displayName: 'Fixture', kind: 'development',
    support: 'basic', status: 'active', contacts: [], licensing: {}, hosted,
    delivery: { channel: 'hosted-link', tier: 'commercial', restrictedFeatures: [], projects: ['Fixture'], connectChannel: 'stable', mirror: null },
  };
}
function register(hosted: Record<string, unknown> = {}) {
  const root = temp();
  put(root, 'tier-manifest.json', JSON.stringify({ defaults: 'commercial', rules: [], registrations: {} }));
  put(root, 'projects/Fixture/project.json', JSON.stringify({ schemaVersion: 2, kind: 'customer', name: 'Fixture', code: 'fixture-code', documents: [] }));
  put(root, 'customers/fixture.json', JSON.stringify(entry(hosted)));
  return root;
}
function published(mode: 'password' | 'link-key' | 'none') {
  return vi.fn(async () => new Response(JSON.stringify(mode === 'none' ? {} : {
    encryption: { enabled: true, probe: 'probe', ...(mode === 'link-key' ? { mode } : {}) },
  }), { status: 200 }));
}
function preflight(root: string, options: Record<string, unknown> = {}) {
  return prepareHostedDeployment({ privateRoot: root, projectKey: 'Fixture', baseUrl,
    env: {}, fetchImpl: published('none'), ...options });
}
function snapshot(root: string): Record<string, { bytes: string; mtime: number }> {
  const files: Record<string, { bytes: string; mtime: number }> = {};
  function visit(rel = '') {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(path);
      else files[path] = { bytes: readFileSync(join(root, path)).toString('base64'), mtime: statSync(join(root, path)).mtimeMs };
    }
  }
  visit();
  return files;
}

describe('one hosted encryption resolver', () => {
  // Every combination uses generated secrets; no credentials in test names.
  for (const mode of [undefined, 'password', 'link-key']) {
    for (const regPassword of [false, true]) for (const regFragment of [false, true]) {
      for (const envPassword of [false, true]) for (const envFragment of [false, true]) {
        it(`mode=${mode ?? 'implicit'}, register password=${regPassword}/fragment=${regFragment}, env password=${envPassword}/fragment=${envFragment}`, () => {
          const rp = secret(), rf = secret(), ep = secret(), ef = secret();
          const customer = entry({ ...(mode ? { mode } : {}), ...(regPassword ? { password: rp } : {}), ...(regFragment ? { fragment: rf } : {}) });
          const env = { ...(envPassword ? { RV_DEPLOY_PASSWORD: ep } : {}), ...(envFragment ? { RV_DEPLOY_FRAGMENT: ef } : {}) };
          const r = resolveHostedEncryption(customer, env);
          const password = envPassword ? ep : regPassword ? rp : null;
          const expectedMode = mode ?? (password ? 'password' : null);
          expect(r).toEqual({
            mode: expectedMode, password: mode === 'link-key' ? null : password,
            fragment: envFragment ? ef : regFragment ? rf : null,
            source: mode === 'link-key' ? (envFragment ? 'env' : 'register') : password ? (envPassword ? 'env' : 'register') : null,
            problems: mode === 'password' && !password ? [expect.stringContaining('requires')] : [],
          });
          if (!r.problems.length) expect(resolveHostedSecrets(customer, env)).toEqual({ password: r.password, fragment: r.fragment, source: r.source });
        });
      }
    }
  }
  it('supports no register entry, preserves fragment-only plaintext and reports invalid input without values', () => {
    expect(resolveHostedEncryption(null, {})).toEqual({ mode: null, password: null, fragment: null, source: null, problems: [] });
    expect(resolveHostedEncryption(null, { RV_DEPLOY_FRAGMENT: secret() }).mode).toBeNull();
    const invalid = `${secret()}!`;
    const r = resolveHostedEncryption(entry({ mode: invalid, fragment: invalid }), {});
    expect(r.problems).toHaveLength(2);
    expect(r.problems.join()).not.toContain(invalid);
    expect(resolveHostedEncryption(entry({ mode: 'link-key', fragment: invalid }), { RV_DEPLOY_FRAGMENT: secret() }).problems).toEqual([]);
  });
  it('validates hosted.mode without weakening password or fragment field validation', () => {
    for (const mode of ['password', 'link-key']) {
      expect(assertCustomerInvariants(entry({ mode }), { fileName: 'fixture' }).errors.filter((s: string) => s.includes('hosted'))).toEqual([]);
    }
    for (const mode of [null, false, 7, {}, secret()]) {
      const errors = assertCustomerInvariants(entry({ mode }), { fileName: 'fixture' }).errors;
      expect(errors.join()).toContain('hosted.mode must be "password" or "link-key"');
      if (typeof mode === 'string') expect(errors.join()).not.toContain(mode);
    }
    const errors = assertCustomerInvariants(entry({ mode: 'link-key', password: secret().slice(0, 3), fragment: secret().slice(0, 5) }), { fileName: 'fixture' }).errors.join();
    expect(errors).toContain('hosted.password');
    expect(errors).toContain('hosted.fragment');
  });
});

describe('published mode detection', () => {
  const cases = [
    [{}, 'none'], [{ encryption: { enabled: false } }, 'none'],
    [{ encryption: { enabled: true, mode: 'link-key' } }, 'link-key'],
    [{ encryption: { enabled: true, probe: 'probe' } }, 'password'],
    [{ encryption: { enabled: true } }, 'unknown'],
    [{ encryption: { enabled: true, mode: 'other', probe: 'probe' } }, 'unknown'],
    [null, 'unknown'], [[], 'unknown'],
  ] as const;
  for (const [settings, expected] of cases) {
    it(`classifies settings ${JSON.stringify(settings)}`, async () => {
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify(settings)));
      expect(await detectPublishedMode(baseUrl, fetchImpl)).toBe(expected);
      expect(fetchImpl).toHaveBeenCalledWith(`${baseUrl}settings.json`, expect.objectContaining({ method: 'GET', cache: 'no-store' }));
    });
  }
  it('maps 404 to none, all other HTTP/network/parse failures to unknown', async () => {
    for (const status of [404, 401, 403, 500]) {
      expect(await detectPublishedMode(baseUrl, async () => new Response('', { status }))).toBe(status === 404 ? 'none' : 'unknown');
    }
    expect(await detectPublishedMode(baseUrl, async () => { throw new Error(secret()); })).toBe('unknown');
    expect(await detectPublishedMode(baseUrl, async () => new Response('not JSON'))).toBe('unknown');
  });
});

describe('deploy preflight and rotation', () => {
  for (const previous of ['password', 'link-key', 'none'] as const) {
    for (const mode of ['password', 'link-key', null] as const) {
      for (const rotateFragment of [false, true]) for (const fromEnv of [false, true]) {
        it(`${previous} -> ${mode ?? 'plaintext'}, rotate=${rotateFragment}, env fragment=${fromEnv}`, async () => {
          const old = secret();
          const root = register({ ...(mode ? { mode } : {}), ...(mode === 'password' ? { password: secret() } : {}), fragment: old });
          const before = readFileSync(join(root, 'customers/fixture.json'), 'utf8');
          const switching = previous !== 'none' && mode !== null && previous !== mode;
          const run = preflight(root, { fetchImpl: published(previous), rotateFragment, env: fromEnv ? { RV_DEPLOY_FRAGMENT: secret() } : {} });
          if (switching && !rotateFragment) await expect(run).rejects.toThrow(/old link would still open it/);
          else if (mode && rotateFragment && fromEnv) await expect(run).rejects.toThrow(/Unset RV_DEPLOY_FRAGMENT/);
          else {
            const result = await run;
            expect(result.hosted.mode).toBe(mode);
            if (mode && rotateFragment) {
              expect(result.fragmentB64).not.toBe(old);
              expect((loadCustomer(root, 'fixture').hosted as any).fragment).toBe(result.fragmentB64);
            } else if (mode && !fromEnv) expect(result.fragmentB64).toBe(old);
          }
          if ((switching && !rotateFragment) || (mode && rotateFragment && fromEnv)) {
            expect(readFileSync(join(root, 'customers/fixture.json'), 'utf8')).toBe(before);
          }
        });
      }
    }
  }
  it('mints and records a missing link-key fragment, then preserves it on republish', async () => {
    const root = register({ mode: 'link-key', password: secret() });
    const first = await preflight(root, { env: { RV_DEPLOY_PASSWORD: secret() } });
    expect(isHostedFragment(first.fragmentB64)).toBe(true);
    expect(first.encryption.password).toBeUndefined();
    expect(first.hosted.password).toBeNull();
    const second = await preflight(root, { fetchImpl: published('link-key') });
    expect(second.fragmentB64).toBe(first.fragmentB64);
    expect((loadCustomer(root, 'fixture').hosted as any).fragment).toBe(first.fragmentB64);
  });
  it('preserves the rotated link on the next publish', async () => {
    const root = register({ mode: 'link-key', fragment: secret() });
    const rotated = await preflight(root, { fetchImpl: published('password'), rotateFragment: true });
    expect((await preflight(root, { fetchImpl: published('link-key') })).fragmentB64).toBe(rotated.fragmentB64);
  });
  it('allows an absent entry, aborts unknown remote state, and never fetches/writes in dry-run', async () => {
    const root = temp();
    expect((await preflight(root)).hosted.mode).toBeNull();
    const configured = register({ mode: 'link-key' });
    await expect(preflight(configured, { fetchImpl: async () => { throw new Error(secret()); } })).rejects.toThrow(/Cannot determine.*settings.json/);
    const before = snapshot(configured);
    const fetchImpl = vi.fn(async () => { throw new Error('must not fetch'); });
    await preflight(configured, { dryRun: true, rotateFragment: true, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(snapshot(configured)).toEqual(before);
  });
  it('aborts explicit password without password and invalid fragments before fetching', async () => {
    for (const hosted of [{ mode: 'password' }, { mode: 'link-key', fragment: `${secret()}!` }]) {
      const root = register(hosted);
      const fetchImpl = published('none');
      await expect(preflight(root, { fetchImpl })).rejects.toThrow(/requires|register.*failed/);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
  it('only the explicit rotation writer may overwrite an existing fragment', () => {
    const old = secret(), next = secret();
    const root = register({ mode: 'link-key', fragment: old, custom: { keep: true } });
    expect(() => recordHostedFragment(root, 'fixture', next)).toThrow(/already carries/);
    rotateHostedFragment(root, 'fixture', next);
    expect(JSON.parse(readFileSync(join(root, 'customers/fixture.json'), 'utf8')).hosted).toEqual({ mode: 'link-key', fragment: next, custom: { keep: true } });
  });
  for (const dryRun of [false, true]) {
    for (const failure of ['read', 'validation', 'ambiguous'] as const) {
      it(`register ${failure} aborts before any upload (dry-run=${dryRun})`, async () => {
        const fragment = secret();
        const root = register({ mode: 'link-key', fragment });
        if (failure === 'read') put(root, 'customers/broken.json', `{"hosted":{"fragment":"${fragment}"},`);
        if (failure === 'validation') put(root, 'customers/broken.json', JSON.stringify(entry({ mode: fragment })));
        if (failure === 'ambiguous') put(root, 'customers/second.json', JSON.stringify({ ...entry({ fragment }), customer: 'second' }));
        const fetchImpl = published('none'), upload = vi.fn();
        const messages: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((...s) => { messages.push(s.join(' ')); });
        vi.spyOn(console, 'error').mockImplementation((...s) => { messages.push(s.join(' ')); });
        const run = async () => {
          try {
            await preflight(root, { dryRun, fetchImpl });
            upload(); // Represents the next CLI step, unreachable on a register error.
          } catch (error) {
            console.error((error as Error).message);
            throw error;
          }
        };
        await expect(run()).rejects.toThrow(/register.*failed.*before upload/);
        expect(upload).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(messages.join('\n')).not.toContain(fragment);
      });
    }
  }
});

describe('link-key staging', () => {
  it('encrypts every protected path with the probe key, leaves the project unchanged, and reuploads equal sizes', async () => {
    const root = temp(), distDir = join(root, 'dist'), projectDir = join(root, 'project');
    put(distDir, 'index.html', '<html></html>');
    put(projectDir, 'project.json', JSON.stringify({ name: 'Fixture', code: 'fixture-code', documents: [] }));
    const originals = {
      'models/a.glb': randomBytes(200), 'cad/b.glb': randomBytes(150),
      'aasx/a.aasx': randomBytes(100), 'aasx/index.json': Buffer.from('{"files":{}}'),
      '.thumbnails/a.webp': randomBytes(90), 'cad/.thumbnails/b.png': randomBytes(80),
    };
    for (const [rel, plain] of Object.entries(originals)) put(projectDir, rel, plain);
    put(projectDir, 'docs/readme.txt', 'unchanged plaintext');
    const before = snapshot(projectDir);
    const fragmentSecret = randomBytes(32);
    let encrypted: string[] = [];
    const options = { distDir, projectDir, encryption: { mode: 'link-key' as const, fragmentSecret, chunkSize: 32 }, onReport: (r: { encrypted: string[] }) => { encrypted = r.encrypted; } };
    const first = await stageHostedProject(options);
    temporary.push(first);
    const second = await stageHostedProject(options);
    temporary.push(second);
    expect(encrypted).toEqual(Object.keys(originals).sort());
    const settings = JSON.parse(readFileSync(join(first, 'settings.json'), 'utf8'));
    expect(settings.encryption).toEqual({ enabled: true, probe: expect.any(String), mode: 'link-key' });
    const probe = Buffer.from(settings.encryption.probe, 'base64');
    const probeHeader = await parseEnvelopeHeader(probe);
    expect(probeHeader.kdf).toBe(1);
    expect(probeHeader.iterations).toBe(0);
    const key = await deriveLinkKey(fragmentSecret, probeHeader.salt);
    expect(Buffer.from(await decryptEnvelope(probe, key)).toString()).toBe(PROBE_PLAINTEXT);
    expect(Buffer.from(await decryptGlbLinkKey(probe, fragmentSecret)).toString()).toBe(PROBE_PLAINTEXT);
    for (const [rel, plain] of Object.entries(originals)) {
      const cipher = readFileSync(join(first, 'p', rel));
      const again = readFileSync(join(second, 'p', rel));
      const header = await parseEnvelopeHeader(cipher);
      expect(header.kdf).toBe(1);
      expect(header.iterations).toBe(0);
      expect(header.salt).toEqual(probeHeader.salt);
      expect(Buffer.from(header.hkdfInfo).toString()).toBe(rel);
      expect(Buffer.from(await decryptGlbLinkKey(cipher, fragmentSecret))).toEqual(plain);
      expect(Buffer.from(await decryptEnvelope(cipher, key))).toEqual(plain);
      expect(again.length).toBe(cipher.length);
      expect(again.equals(cipher)).toBe(false);
    }
    const local = collectLocalFiles(second);
    const remote = new Map(collectLocalFiles(first).map((f: { rel: string; size: number }) => [f.rel.toLowerCase(), f.size]));
    const forced = hostedForcedUploadRels(encrypted);
    const selected = selectFilesToUpload(local, remote, { alwaysUploadGlbs: true, alwaysUploadRel: forced }).map((f: { rel: string }) => f.rel);
    for (const rel of Object.keys(originals)) expect(selected).toContain(`p/${rel}`);
    expect(readFileSync(join(first, 'p/docs/readme.txt'), 'utf8')).toBe('unchanged plaintext');
    expect(snapshot(projectDir)).toEqual(before);
    const secondSettings = JSON.parse(readFileSync(join(second, 'settings.json'), 'utf8'));
    expect((await parseEnvelopeHeader(Buffer.from(secondSettings.encryption.probe, 'base64'))).salt).not.toEqual(probeHeader.salt);
  });
  it('keeps password settings and encryption compatible without a mode field', async () => {
    const root = temp(), distDir = join(root, 'dist'), projectDir = join(root, 'project');
    put(distDir, 'index.html', '<html></html>');
    put(projectDir, 'project.json', JSON.stringify({ name: 'Fixture', code: 'fixture-code', documents: [] }));
    const plain = randomBytes(100), password = secret(), fragmentSecret = randomBytes(32);
    put(projectDir, 'a.glb', plain);
    for (const mode of [undefined, 'password']) {
      const staging = await stageHostedProject({ distDir, projectDir, encryption: { mode: mode as any, password, fragmentSecret, iterations: 1000 } });
      temporary.push(staging);
      const settings = JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'));
      expect(settings.encryption).toEqual({ enabled: true, probe: expect.any(String) });
      expect((await parseEnvelopeHeader(Buffer.from(settings.encryption.probe, 'base64'))).kdf).toBe(0);
      expect(Buffer.from(await decryptGlb(readFileSync(join(staging, 'p/a.glb')), password, fragmentSecret))).toEqual(plain);
    }
    expect(JSON.parse(generateHostedSettings({ encryption: { mode: 'password', probe: 'probe' } })).encryption).toEqual({ enabled: true, probe: 'probe' });
    expect(JSON.parse(generateHostedSettings({ encryption: { mode: 'link-key', probe: 'probe' } })).encryption).toEqual({ enabled: true, probe: 'probe', mode: 'link-key' });
    expect(JSON.parse(generateHostedSettings()).encryption).toBeUndefined();
    await expect(stageHostedProject({ distDir, projectDir, encryption: { mode: 'password', fragmentSecret } })).rejects.toThrow(/requires/);
  });
});

describe('secret redaction and link output', () => {
  it('masks both secrets in every register display, including fragment-only entries', () => {
    const password = secret(), fragment = secret();
    const customer = entry({ mode: 'link-key', password, fragment });
    for (const redact of [redactHostedSecrets, redactRegisterSecrets]) {
      const redacted = redact(customer);
      expect(redacted.hosted).toEqual({ mode: 'link-key', password: '••••••••', fragment: '••••••••' });
      expect(JSON.stringify(redacted)).not.toContain(fragment);
      expect(JSON.stringify(redacted)).not.toContain(password);
      expect(redact(entry({ fragment })).hosted.fragment).toBe('••••••••');
    }
    expect(customer.hosted.fragment).toBe(fragment);
  });
  for (const mode of ['password', 'link-key']) for (const dryRun of [false, true]) {
    it(`${mode} output sends secrets only to opted-in stdout (dry-run=${dryRun})`, () => {
      const fragment = secret(), password = secret();
      const customer = entry({ mode, fragment, password });
      const hosted = resolveHostedEncryption(customer, {});
      const logs: string[] = [], stdout: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')); });
      vi.spyOn(console, 'error').mockImplementation((...args) => { logs.push(args.join(' ')); });
      vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout.push(String(s)); return true; }) as typeof process.stdout.write);
      const input = { baseUrl, customer, hosted, fragmentB64: fragment, dryRun };
      printHostedLink(input);
      expect(stdout).toEqual([]);
      expect(logs.join()).toContain(baseUrl);
      printHostedLink({ ...input, printLink: true });
      expect(stdout).toEqual(dryRun ? [] : [`${baseUrl}#k=${fragment}\n`]);
      stdout.length = 0;
      printHostedLink({ ...input, linkWithPassword: true });
      expect(stdout).toEqual(!dryRun && mode === 'password' ? [`${baseUrl}#k=${fragment}&pw=${encodeURIComponent(password)}\n`] : []);
      expect(logs.join('\n')).not.toContain(fragment);
      expect(logs.join('\n')).not.toContain(password);
    });
  }
});
