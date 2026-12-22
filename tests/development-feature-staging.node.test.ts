import { stageAndBuild } from '../scripts/bunny-deploy.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { workspaceFixture } from './helpers/customer-workspace-fixture';
import { assertNoCrossTierLeak, deliverableFeatures, deliverableSourceExcludes, generateCustomerPrivatePlugins, loadTierManifest, stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';

// Real staging copies are legitimately heavy I/O on the 6-thread/8-worker test machines, 5 s default exceeded under load.
const stagingTimeout = 20_000;
const shared: string[] = [];
afterAll(() => shared.forEach(path => rmSync(path, { recursive: true, force: true })));
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const profile = { tier: 'commercial' as const, restrictedFeatures: [] as string[] };

function manifestFixture(path: string, source = path) {
  const raw = JSON.parse(readFileSync(source, 'utf8'));
  const load = () => { writeFileSync(path, JSON.stringify(raw)); return loadTierManifest(path); };
  return { raw, load };
}

function fixture(roots = temporary) {
  const f = workspaceFixture(roots);
  const { raw, load } = manifestFixture(join(f.privateRoot, 'tier-manifest.json'));
  raw.registrations.development = { adapter: './development/register', status: 'development', sources: ['src/development/**'], activation: ['command:development.run'] };
  raw.rules.push({ path: 'src/development/**', tier: 'commercial', feature: 'development' });
  mkdirSync(join(f.privateRoot, 'src/development'), { recursive: true });
  for (const name of ['register.ts', 'body.ts']) writeFileSync(join(f.privateRoot, 'src/development', name), 'export {};');
  return { ...f, raw, load };
}

// Share only read-only inputs. Each audience gets a fresh output, including for leak injection.
function stagingFixture(withStub: boolean) {
  const f = fixture(shared);
  const manifest = f.load();
  if (withStub) {
    mkdirSync(join(f.core, 'src/private-stubs/development'), { recursive: true });
    writeFileSync(join(f.core, 'src/private-stubs/development/body.ts'), 'export const stub = true;\n');
  }
  return { core: f.core, privateRoot: f.privateRoot, delivery: f.delivery, manifest };
}
let standard: ReturnType<typeof stagingFixture>;
let stubbed: ReturnType<typeof stagingFixture>;
beforeAll(() => {
  standard = stagingFixture(false);
  stubbed = stagingFixture(true);
});

// Validation mutates only the manifest. Give each case its own real file and data.
function isolatedManifest() {
  const root = mkdtempSync(join(tmpdir(), 'rv-development-'));
  temporary.push(root);
  return manifestFixture(join(root, 'tier-manifest.json'), join(standard.privateRoot, 'tier-manifest.json'));
}

describe('development delivery', () => {
  it.each(['customer', 'community', 'demo', undefined, 'unknown'])('withholds development for %s', { timeout: stagingTimeout }, audience => {
    const f = standard;
    const { manifest } = f;
    expect(generateCustomerPrivatePlugins(manifest, profile, audience)).not.toContain("'development'");
    const staged = stageFilteredSourceTree({ coreRoot: f.core, privateRoot: f.privateRoot, projectKey: 'acme', delivery: f.delivery, profile, audience });
    temporary.push(staged.workspaceRoot);
    for (const name of ['register.ts', 'body.ts']) expect(existsSync(join(staged.privateRoot!, 'src/development', name))).toBe(false);
    mkdirSync(join(staged.privateRoot!, 'src/development'), { recursive: true });
    writeFileSync(join(staged.privateRoot!, 'src/development/body.ts'), 'leak');
    expect(() => assertNoCrossTierLeak(staged.workspaceRoot, manifest, profile, audience)).toThrow(/Development source leak/);
  });
  // Demo deploy 05.12.2026 aborted with "Development source leak: src/features/mechanism-planner.body.ts":
  // the withheld body has a public stub in src/private-stubs, staged as its fallback. The stub is no leak.
  it.each(['customer', 'demo'])('accepts the public stub of a withheld development source for %s', { timeout: stagingTimeout }, audience => {
    const f = stubbed;
    const { manifest } = f;
    const staged = stageFilteredSourceTree({ coreRoot: f.core, privateRoot: f.privateRoot, projectKey: 'acme', delivery: f.delivery, profile, audience });
    temporary.push(staged.workspaceRoot);
    const body = join(staged.privateRoot!, 'src/development/body.ts');
    expect(readFileSync(body, 'utf8')).toBe('export const stub = true;\n');
    expect(() => assertNoCrossTierLeak(staged.workspaceRoot, manifest, profile, audience)).not.toThrow();
    writeFileSync(body, 'export const stub = true; // private');
    expect(() => assertNoCrossTierLeak(staged.workspaceRoot, manifest, profile, audience)).toThrow(/Development source leak/);
  });
  it.each(['beta', 'dev'])('delivers development for %s', { timeout: stagingTimeout }, audience => {
    const f = standard;
    const { manifest } = f;
    expect(generateCustomerPrivatePlugins(manifest, profile, audience)).toContain("'development'");
    const staged = stageFilteredSourceTree({ coreRoot: f.core, privateRoot: f.privateRoot, projectKey: 'acme', delivery: f.delivery, profile, audience });
    temporary.push(staged.workspaceRoot);
    expect(existsSync(join(staged.privateRoot!, 'src/development/body.ts'))).toBe(true);
    expect(() => assertNoCrossTierLeak(staged.workspaceRoot, manifest, profile, audience)).not.toThrow();
  });
  it('rejects transitive dependencies on withheld development', () => {
    const f = isolatedManifest();
    f.raw.registrations['commercial-feature'].requires = ['middle'];
    f.raw.registrations.middle = { adapter: './middle/register', requires: ['development'] };
    f.raw.rules.push({ path: 'src/middle/**', tier: 'commercial', feature: 'middle' });
    expect(() => deliverableFeatures(f.load(), null, profile)).toThrow(/requires withheld development feature development/);
    expect(deliverableFeatures(f.load(), null, profile, 'beta')).toContain('development');
  });
  it('still requires restricted entitlement', () => {
    const f = isolatedManifest(); f.raw.rules.at(-1).tier = 'restricted'; const m = f.load();
    expect(deliverableFeatures(m, null, profile, 'beta')).not.toContain('development');
    expect(deliverableFeatures(m, null, { ...profile, restrictedFeatures: ['development'] }, 'beta')).toContain('development');
    expect(deliverableFeatures(m, null, { ...profile, restrictedFeatures: ['development'] }, 'customer')).not.toContain('development');
  });
  it('keeps sources shared with a delivered feature or independent tier rule', { timeout: stagingTimeout }, () => {
    const f = fixture(); f.raw.registrations['commercial-feature'].sources = ['src/development/body.ts'];
    let excluded = deliverableSourceExcludes(f.load(), profile);
    expect(excluded('src/development/body.ts')).toBe(false);
    expect(excluded('src/development/register.ts')).toBe(true);
    const staged = stageFilteredSourceTree({ coreRoot: f.core, privateRoot: f.privateRoot, projectKey: 'acme', delivery: f.delivery, profile });
    temporary.push(staged.workspaceRoot);
    expect(existsSync(join(staged.privateRoot!, 'src/development/body.ts'))).toBe(true);
    expect(() => assertNoCrossTierLeak(staged.workspaceRoot, f.load(), profile)).not.toThrow();
    f.raw.rules.at(-1).feature = undefined;
    excluded = deliverableSourceExcludes(f.load(), profile);
    expect(excluded('src/development/other.ts')).toBe(false);
  });
  it.each([undefined, []])('rejects missing/empty development sources %s', sources => {
    const f = isolatedManifest(); f.raw.registrations.development.sources = sources;
    expect(f.load).toThrow(/non-empty sources/);
  });
  it.each([undefined, ['startup'], ['idle', 'startup']])('rejects eager development activation %s', activation => {
    const f = isolatedManifest(); f.raw.registrations.development.activation = activation;
    expect(f.load).toThrow(/lazy activation/);
  });
  it.each(['sources', 'docs'])('validates safe %s paths', key => {
    const f = isolatedManifest(); f.raw.registrations.development[key] = ['../escape'];
    expect(f.load).toThrow(/unsafe/);
  });
});

it.each(['demo', 'private'] as const)('deploy staging passes the safe audience for %s', { timeout: stagingTimeout }, mode => {
 const f = standard;
 const stage = (options: any) => {
   expect(options.audience).toBe(mode === 'demo' ? 'demo' : 'customer');
   const result = stageFilteredSourceTree({ ...options, coreRoot: f.core, privateRoot: f.privateRoot, profile, delivery: f.delivery, projectKey: 'acme' });
   temporary.push(result.workspaceRoot);
   expect(existsSync(join(result.privateRoot!, 'src/development/body.ts'))).toBe(false);
   return result;
 };
 stageAndBuild({ mode, dryRun: true }, { stage, assertTierLeak: () => {}, build: (_root: string, options: any) => { expect(options.audience).toBe(mode === 'demo' ? 'demo' : 'customer'); return {}; } });
});
it.each(['vite.embed.config.ts', 'vite.embed-pro.config.ts', 'scripts/generate-customer-workspace.mjs'])('%s stages customer audience explicitly (embed and CONNECT delivery)', file => {
 const source = readFileSync(file, 'utf8');
 for (const call of source.matchAll(/stageFilteredSourceTree\(\{([\s\S]*?)\}\)/g)) expect(call[1]).toContain("audience: 'customer'");
});
