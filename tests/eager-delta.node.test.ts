// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2641 9.7: paired fixture repositories, measured by the real CLI and pin walker. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { gitTreeFs, readGitTree } from '../scripts/lib/eager-git-tree.mjs';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';

type Pair = { web: string; private: string };
type State = Pair & { bytes: number };
type Result = { metric: 'pin' | 'full'; base: State; head: State; upstream: State | null; totalDelta: number; ownDelta: number;
  upstreamDelta: number | null; max: number; topFiles: { file: string; delta: number }[] };
type Fixture = { root: string; privateRoot: string; base: Pair };
const ROOT = resolve(__dirname, '..');
const CLI = resolve(ROOT, 'scripts/eager-delta.mjs');
const MEASURE = resolve(ROOT, 'scripts/measure-socket-eager.mjs');
const directories: string[] = [];
afterAll(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function put(root: string, file: string, source: string) {
  const path = resolve(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source, 'utf8');
}
function commit(root: string, message: string): string {
  git(root, 'add', '.');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}
function fixture(): Fixture {
  const parent = mkdtempSync(join(tmpdir(), 'rv-eager-delta-'));
  directories.push(parent);
  const root = resolve(parent, 'realvirtual-WebViewer~');
  const privateRoot = resolve(parent, 'realvirtual-WebViewer-Private~');
  for (const dir of [root, privateRoot]) {
    mkdirSync(dir);
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');
  }
  put(root, 'src/main.ts', 'import { value } from "./value";\n'
    + 'import { secret } from "@rv-private/secret";\n'
    + 'const lazy = () => import("./lazy");\nconsole.log(value, secret, lazy);\n');
  put(root, 'src/value.ts', 'export const value = "base";\n');
  put(root, 'src/lazy.ts', 'export const lazy = "lazy";\n');
  put(root, 'tests/bundle-budgets.json', JSON.stringify({ pins: {
    'eager-source-graph': { budgetBytes: 1000000, measuredBytes: 1 },
  } }));
  put(privateRoot, 'src/secret.ts', 'export const secret = "private";\n');
  const base = { web: commit(root, 'Base web'), private: commit(privateRoot, 'Base private') };
  for (const dir of [root, privateRoot]) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { root, privateRoot, base };
}
const encoded = (pair: Pair) => `web=${pair.web},private=${pair.private}`;
const heads = (item: Fixture): Pair => ({ web: git(item.root, 'rev-parse', 'HEAD'), private: git(item.privateRoot, 'rev-parse', 'HEAD') });
function run(item: Fixture, args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, '--root', item.root, ...args], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, RV_EXTENSIONS_DIR: '', ...env }, windowsHide: true,
  });
}
function result(runResult: ReturnType<typeof run>, status = 0): Result {
  expect(runResult.error).toBeUndefined();
  expect(runResult.status, runResult.stderr).toBe(status);
  const lines = runResult.stdout.split(/\r?\n/).filter(line => line.startsWith('RV-EAGER-DELTA '));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0].slice('RV-EAGER-DELTA '.length)) as Result;
}
function failure(runResult: ReturnType<typeof run>, message?: string) {
  expect(runResult.error).toBeUndefined();
  expect(runResult.status).toBe(2);
  expect(runResult.stdout).toBe('');
  expect(runResult.stdout).not.toContain('RV-EAGER-DELTA');
  expect(runResult.stdout).not.toContain('Total eager delta:');
  expect(runResult.stderr).toMatch(/^Eager delta measurement failed: .+\r?\n$/);
  expect(runResult.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  if (message) expect(runResult.stderr.trim()).toBe(`Eager delta measurement failed: ${message}`);
}
function grow(root: string, file: string, count: number, message = 'Plan growth'): string {
  const old = readFileSync(resolve(root, file), 'utf8');
  put(root, file, old + `export const extra${count} = "${'x'.repeat(count)}";\n`);
  return commit(root, message);
}

describe('paired eager delta (9.7)', { timeout: 60_000 }, () => {
  for (const scope of ['public', 'private'] as const) {
    it(`full measures added, grown and removed glob modules from the ${scope} commit inventory (plan-2656 9.3)`, () => {
      const item = fixture();
      const root = scope === 'public' ? item.root : item.privateRoot;
      const prefix = scope === 'public' ? '' : 'private/';
      const entry = scope === 'public' ? 'src/value.ts' : 'src/secret.ts';
      const original = readFileSync(resolve(root, entry), 'utf8');
      put(root, entry, original + "const modules = (import.meta as unknown as { glob: unknown }).glob('./matches/*.ts', { eager: true, import: 'default' });\n");
      put(root, 'src/matches/Existing.ts', 'import "../shared";\nexport const existing = 1;\n');
      put(root, 'src/shared.ts', 'export const shared = 1;\n');
      commit(root, 'Start full glob fixture');
      const baseline = heads(item);
      const addedText = 'export const added = "Grüße";\n';
      put(root, 'src/matches/Added.ts', addedText);
      commit(root, 'Add glob match');
      const added = heads(item);
      const additionArgs = ['--base', encoded(baseline), '--head', encoded(added), '--metric', 'full'];
      const addition = result(run(item, additionArgs));
      expect(addition.metric).toBe('full');
      expect(addition.totalDelta).toBe(Buffer.byteLength(addedText));
      expect(addition.topFiles).toEqual([{ file: prefix + 'src/matches/Added.ts', delta: Buffer.byteLength(addedText) }]);
      put(root, 'src/matches/Uncommitted.ts', 'export const dirty = "must not count";\n');
      expect(result(run(item, additionArgs))).toEqual(addition);
      rmSync(resolve(root, 'src/matches/Uncommitted.ts'));
      grow(root, 'src/matches/Added.ts', 61, 'Grow glob module');
      const grown = heads(item);
      const growth = result(run(item, ['--base', encoded(added), '--head', encoded(grown), '--metric', 'full']));
      const grownBytes = Buffer.byteLength(readFileSync(resolve(root, 'src/matches/Added.ts'), 'utf8'));
      expect(growth.totalDelta).toBe(grownBytes - Buffer.byteLength(addedText));
      git(root, 'rm', 'src/matches/Added.ts');
      commit(root, 'Remove glob match');
      const removal = result(run(item, ['--base', encoded(grown), '--metric', 'full']));
      expect(removal.totalDelta).toBe(-grownBytes);
      expect(removal.topFiles).toEqual([{ file: prefix + 'src/matches/Added.ts', delta: -grownBytes }]);
      const pin = result(run(item, ['--base', encoded(baseline), '--head', encoded(grown), '--metric', 'pin']));
      expect(pin.metric).toBe('pin');
      expect(pin.totalDelta).toBe(0);
    });

    it(`full counts transitive mjs growth in ${scope} while pin stays byte-identical (plan-2656 9.3)`, () => {
      const item = fixture();
      const root = scope === 'public' ? item.root : item.privateRoot;
      const prefix = scope === 'public' ? '' : 'private/';
      const entry = scope === 'public' ? 'src/value.ts' : 'src/secret.ts';
      put(root, entry, 'import "./engine.mjs";\n' + readFileSync(resolve(root, entry), 'utf8'));
      put(root, 'src/engine.mjs', 'import "./tail.mjs";\nexport const engine = 1;\n');
      put(root, 'src/tail.mjs', 'export const tail = 1;\n');
      commit(root, 'Mjs fixture');
      const baseline = heads(item);
      const before = Buffer.byteLength(readFileSync(resolve(root, 'src/tail.mjs'), 'utf8'));
      grow(root, 'src/tail.mjs', 73, 'Grow mjs');
      const after = Buffer.byteLength(readFileSync(resolve(root, 'src/tail.mjs'), 'utf8'));
      const args = ['--base', encoded(baseline)];
      const full = result(run(item, [...args, '--metric', 'full']));
      expect(full.totalDelta).toBe(after - before);
      expect(full.topFiles).toEqual([{ file: prefix + 'src/tail.mjs', delta: after - before }]);
      const explicitPin = result(run(item, [...args, '--metric', 'pin']));
      expect(explicitPin.totalDelta).toBe(0);
      expect(result(run(item, args))).toEqual(PIN_METRIC === 'pin' ? explicitPin : full);
    });
  }

  it('full rejects outside-view static imports and glob inventories with exit two (plan-2656 9.3)', () => {
    for (const edge of ['import "../../outside/secret.mjs";\n',
      'const modules = import.meta.glob("../../outside/*.ts", { eager: true });\n']) {
      const item = fixture();
      put(resolve(item.root, '..'), 'outside/secret.mjs', 'export const outside = 1;\n');
      put(resolve(item.root, '..'), 'outside/match.ts', 'export const outside = 2;\n');
      put(item.root, 'src/value.ts', edge + 'export const value = 1;\n');
      commit(item.root, 'Outside view edge');
      const measured = run(item, ['--base', encoded(item.base), '--metric', 'full']);
      failure(measured);
      expect(measured.stderr).toContain('outside the git views');
    }
  });

  it('rejects unknown metric names without printing a result', () => {
    const item = fixture();
    failure(run(item, ['--base', encoded(item.base), '--metric', 'invalid']), 'Metric must be pin or full');
  });

  it('the strict filesystem rejects every outside-view operation without disk fallback', () => {
    const item = fixture();
    const fs = gitTreeFs([readGitTree(item.root, item.base.web), readGitTree(item.privateRoot, item.base.private)], { strict: true });
    const outside = resolve(item.root, '../outside');
    expect(() => fs.existsSync(outside)).toThrow('outside the git views');
    expect(() => fs.readFileSync(outside, 'utf8')).toThrow('outside the git views');
    expect(() => fs.inventory(outside)).toThrow('outside the git views');
  });

  it('the delta equals the difference of two complete Git measurements', () => {
    const item = fixture();
    const before = result(run(item, ['--base', encoded(item.base), '--head', encoded(item.base)]));
    grow(item.root, 'src/value.ts', 30);
    const head = heads(item);
    const after = result(run(item, ['--base', encoded(head), '--head', encoded(head)]));
    const delta = result(run(item, ['--base', encoded(item.base), '--head', encoded(head)]));
    expect(before.totalDelta).toBe(0);
    expect(after.totalDelta).toBe(0);
    expect(delta.totalDelta).toBe(after.head.bytes - before.head.bytes);
    expect(delta.totalDelta).toBe(delta.head.bytes - delta.base.bytes);
    expect(delta.ownDelta).toBe(delta.totalDelta);
    expect(delta.upstreamDelta).toBeNull();
    expect(delta.upstream).toBeNull();
    expect(delta.max).toBe(2000);
  });

  it('growth only in the private repository is counted and reported per file', () => {
    const item = fixture();
    grow(item.privateRoot, 'src/secret.ts', 80);
    const measured = result(run(item, ['--base', encoded(item.base)]));
    expect(measured.head.web).toBe(item.base.web);
    expect(measured.head.private).not.toBe(item.base.private);
    expect(measured.totalDelta).toBeGreaterThan(80);
    expect(measured.topFiles).toEqual([{ file: 'private/src/secret.ts', delta: measured.totalDelta }]);
  });

  it('both base and explicit head ignore dirty private and public worktree files', () => {
    const item = fixture();
    const head = { ...item.base, private: grow(item.privateRoot, 'src/secret.ts', 40) };
    const clean = result(run(item, ['--base', encoded(item.base), '--head', encoded(head)]));
    put(item.privateRoot, 'src/secret.ts', 'BROKEN DISK CONTENT');
    put(item.root, 'src/main.ts', 'BROKEN DISK ENTRY');
    const dirty = result(run(item, ['--base', encoded(item.base), '--head', encoded(head)]));
    expect(dirty).toEqual(clean);
  });

  it('upstream merges separate upstream and own shares across both repositories', () => {
    const item = fixture();
    const upstream = { web: grow(item.root, 'src/value.ts', 3000, 'Main web growth'),
      private: grow(item.privateRoot, 'src/secret.ts', 300, 'Main private growth') };
    git(item.root, 'checkout', '-b', 'feature/own', item.base.web);
    put(item.root, 'src/own.ts', 'export const own = true;\n');
    const main = readFileSync(resolve(item.root, 'src/main.ts'), 'utf8');
    put(item.root, 'src/main.ts', `import "./own";\n${main}`);
    commit(item.root, 'Own plan');
    git(item.root, 'merge', '--no-ff', 'main', '-m', 'Merge upstream');
    const measured = result(run(item, ['--base', encoded(item.base), '--upstream', encoded(upstream), '--max', '100']));
    const upstreamOnly = result(run(item, ['--base', encoded(item.base), '--head', encoded(upstream), '--max', '10000']));
    expect(measured.totalDelta).toBeGreaterThan(3000);
    expect(measured.upstreamDelta).toBe(upstreamOnly.totalDelta);
    expect(measured.ownDelta).toBe(measured.totalDelta - upstreamOnly.totalDelta);
    expect(measured.ownDelta).toBeGreaterThan(0);
    expect(measured.ownDelta).toBeLessThanOrEqual(100);
    expect(measured.upstream).toMatchObject(upstream);
  });

  it('two plans one after another can be measured on the same base', () => {
    const item = fixture();
    grow(item.root, 'src/value.ts', 20, 'Plan one');
    const first = result(run(item, ['--base', encoded(item.base)]));
    grow(item.privateRoot, 'src/secret.ts', 50, 'Plan two');
    const second = result(run(item, ['--base', encoded(item.base)]));
    const secondOwn = result(run(item, ['--base', encoded(item.base), '--upstream', encoded(first.head)]));
    expect(second.totalDelta).toBeGreaterThan(first.totalDelta);
    expect(secondOwn.ownDelta).toBe(second.totalDelta - first.totalDelta);
    expect(secondOwn.upstreamDelta).toBe(first.totalDelta);
  });

  it('an already landed phase is excluded when base is its landing commit pair', () => {
    const item = fixture();
    grow(item.root, 'src/value.ts', 50, 'Landed phase');
    const landing = heads(item);
    grow(item.privateRoot, 'src/secret.ts', 25, 'Next phase');
    const all = result(run(item, ['--base', encoded(item.base)]));
    const next = result(run(item, ['--base', encoded(landing)]));
    const landed = result(run(item, ['--base', encoded(item.base), '--head', encoded(landing)]));
    expect(next.base).toMatchObject(landing);
    expect(next.totalDelta).toBe(all.totalDelta - landed.totalDelta);
    expect(next.topFiles.map(row => row.file)).toEqual(['private/src/secret.ts']);
  });

  it('per-file deltas include lazy files, sorted by absolute code delta', () => {
    const item = fixture();
    grow(item.root, 'src/value.ts', 20);
    grow(item.root, 'src/lazy.ts', 200);
    grow(item.privateRoot, 'src/secret.ts', 40);
    const measuredRun = run(item, ['--base', encoded(item.base)]);
    const measured = result(measuredRun);
    expect(measured.topFiles.map(row => row.file)).toEqual(['private/src/secret.ts', 'src/value.ts']);
    const tableFiles = measuredRun.stdout.split(/\r?\n/).filter(line => /^[+-]?\d+\t[+-]?\d+\t/.test(line))
      .map(line => line.split('\t')[2]);
    expect(tableFiles).toEqual(['src/lazy.ts', 'private/src/secret.ts', 'src/value.ts']);
    expect(measuredRun.stdout).toMatch(/\+\d+\t\+0\tsrc\/lazy.ts/);
    expect(measured.totalDelta).toBe(measured.topFiles.reduce((sum, row) => sum + row.delta, 0));
  });

  it('a source removal produces a negative per-file and total delta', () => {
    const item = fixture();
    const old = readFileSync(resolve(item.root, 'src/value.ts'), 'utf8');
    const main = readFileSync(resolve(item.root, 'src/main.ts'), 'utf8');
    put(item.root, 'src/main.ts', main.replace('import { value } from "./value";\n', ''));
    git(item.root, 'rm', 'src/value.ts');
    commit(item.root, 'Remove eager source');
    const measured = result(run(item, ['--base', encoded(item.base), '--max', '0']));
    expect(measured.totalDelta).toBeLessThan(0);
    expect(measured.topFiles).toContainEqual({ file: 'src/value.ts', delta: -Buffer.byteLength(old) });
  });

  it('changed files outside the source metric are still listed with zero code delta', () => {
    const item = fixture();
    put(item.root, 'README.md', 'Changed documentation.\n');
    put(item.privateRoot, 'asset.bin', 'Changed non-source asset.');
    commit(item.root, 'Documentation change');
    commit(item.privateRoot, 'Asset change');
    const measuredRun = run(item, ['--base', encoded(item.base), '--max', '0']);
    const measured = result(measuredRun);
    expect(measured.totalDelta).toBe(0);
    expect(measured.topFiles).toEqual([]);
    expect(measuredRun.stdout).toContain('+0\t+0\tREADME.md');
    expect(measuredRun.stdout).toContain('+0\t+0\tprivate/asset.bin');
  });

  it('unchanged code moved out of the eager graph still contributes to the total delta', () => {
    const item = fixture();
    const valueBytes = Buffer.byteLength(readFileSync(resolve(item.root, 'src/value.ts'), 'utf8'));
    const main = readFileSync(resolve(item.root, 'src/main.ts'), 'utf8');
    put(item.root, 'src/main.ts', main.replace('import { value } from "./value";', 'const value = () => import("./value");'));
    commit(item.root, 'Relocate behind a dynamic import');
    const measuredRun = run(item, ['--base', encoded(item.base)]);
    const measured = result(measuredRun);
    expect(measured.topFiles[0]).toEqual({ file: 'src/value.ts', delta: -valueBytes });
    expect(measured.topFiles.every(row => row.delta !== 0)).toBe(true);
    expect(measuredRun.stdout).toMatch(/\+0\t-\d+\tsrc\/value.ts/);
  });

  it('comment-only growth and CRLF do not change the pin metric', () => {
    const item = fixture();
    const text = readFileSync(resolve(item.privateRoot, 'src/secret.ts'), 'utf8');
    put(item.privateRoot, 'src/secret.ts', (`/* ${'comment'.repeat(100)} */${text}`).replace(/\n/g, '\r\n'));
    commit(item.privateRoot, 'Comments and CRLF');
    const measuredRun = run(item, ['--base', encoded(item.base), '--max', '0']);
    const measured = result(measuredRun);
    expect(measured.totalDelta).toBe(0);
    expect(measured.topFiles).toEqual([]);
    expect(measuredRun.stdout).toContain('+0\t+0\tprivate/src/secret.ts');
  });

  it('type-only, dynamic, package and non-TypeScript imports keep the pin exclusions', () => {
    const item = fixture();
    const extra = 'import type { OnlyType } from "./missing-type";\n'
      + 'import data from "./data.json";\nimport "some-package";\nimport "./theme.css";\n'
      + 'import "./plain.js";\n';
    const main = readFileSync(resolve(item.root, 'src/main.ts'), 'utf8');
    put(item.root, 'src/main.ts', extra + main);
    put(item.root, 'src/data.json', '{"ignored":true}');
    put(item.root, 'src/theme.css', 'body { color: red; }');
    put(item.root, 'src/plain.js', 'export const ignored = true;');
    commit(item.root, 'Excluded imports');
    const measuredRun = run(item, ['--base', encoded(item.base)]);
    const measured = result(measuredRun);
    expect(measured.totalDelta).toBe(Buffer.byteLength(extra));
    expect(measured.topFiles).toEqual([{ file: 'src/main.ts', delta: Buffer.byteLength(extra) }]);
    for (const file of ['src/data.json', 'src/theme.css', 'src/plain.js']) {
      expect(measuredRun.stdout).toContain(`+0\t+0\t${file}`);
    }
  });

  it('machine topFiles contains at most ten entries while stdout lists every changed file', () => {
    const item = fixture();
    const main = readFileSync(resolve(item.root, 'src/main.ts'), 'utf8');
    let imports = '';
    for (let index = 0; index < 12; index++) {
      put(item.root, `src/new-${index}.ts`, `export const added = "${'x'.repeat(index)}";\n`);
      imports += `import "./new-${index}";\n`;
    }
    put(item.root, 'src/main.ts', imports + main);
    put(item.root, 'src/lazy.ts', `export const lazy = "${'x'.repeat(1000)}";\n`);
    commit(item.root, 'Many eager files and larger lazy growth');
    const measuredRun = run(item, ['--base', encoded(item.base)]);
    const measured = result(measuredRun);
    expect(measured.topFiles).toHaveLength(10);
    expect(measured.topFiles.every(row => row.delta !== 0 && row.file !== 'src/lazy.ts')).toBe(true);
    const magnitudes = measured.topFiles.map(row => Math.abs(row.delta));
    expect(magnitudes).toEqual([...magnitudes].sort((a, b) => b - a));
    expect(measured.topFiles[0]).toEqual({ file: 'src/main.ts', delta: Buffer.byteLength(imports) });
    for (let index = 0; index < 12; index++) expect(measuredRun.stdout).toContain(`src/new-${index}.ts`);
    expect(measuredRun.stdout).toMatch(/\+\d+\t\+0\tsrc\/lazy.ts/);
    expect(measured.totalDelta).toBeGreaterThan(0);
  });

  it('exit codes are zero at the maximum and one above it', () => {
    const item = fixture();
    grow(item.privateRoot, 'src/secret.ts', 2100);
    const measured = result(run(item, ['--base', encoded(item.base)]), 1);
    expect(measured.ownDelta).toBeGreaterThan(2000);
    result(run(item, ['--base', encoded(item.base), '--max', String(measured.ownDelta)]));
    result(run(item, ['--base', encoded(item.base), '--max', String(measured.ownDelta - 1)]), 1);
  });

  it('a missing public commit exits two without printing a number', () => {
    const item = fixture();
    failure(run(item, ['--base', encoded({ ...item.base, web: 'missing-web-commit' })]));
  });

  it('a missing private commit exits two without printing a number', () => {
    const item = fixture();
    failure(run(item, ['--base', encoded({ ...item.base, private: 'missing-private-commit' })]), 'Required commit is unavailable');
  });

  it('a missing private repository exits two without disk fallback', () => {
    const item = fixture();
    rmSync(item.privateRoot, { recursive: true });
    failure(run(item, ['--base', encoded(item.base)]));
  });

  it('a missing private ref in a supplied pair exits two', () => {
    const item = fixture();
    failure(run(item, ['--base', `web=${item.base.web}`]));
  });

  it('a missing head commit exits two without a partial base result', () => {
    const item = fixture();
    failure(run(item, ['--base', encoded(item.base), '--head', encoded({ ...item.base, private: 'missing-head' })]),
      'Required commit is unavailable');
  });

  it('a missing upstream commit exits two without partial totals', () => {
    const item = fixture();
    failure(run(item, ['--base', encoded(item.base), '--upstream', encoded({ ...item.base, private: 'missing-upstream' })]),
      'Required commit is unavailable');
  });

  it('error diagnostics preserve numeric details on one stderr line while stdout stays empty', () => {
    const item = fixture();
    const measuredRun = run(item, ['--base', encoded(item.base)], { RV_EXTENSIONS_DIR: 'missing-2641\nextension' });
    failure(measuredRun);
    expect(measuredRun.stderr).toContain('RV_EXTENSIONS_DIR=missing-2641 extension has no index.ts / index.tsx');
  });

  it('a walker mismatch from an unresolved static local import exits two', () => {
    const item = fixture();
    put(item.privateRoot, 'src/secret.ts', 'import "./missing-source";\nexport const secret = 1;\n');
    commit(item.privateRoot, 'Invalid graph');
    failure(run(item, ['--base', encoded(item.base)]));
  });

  it('a missing entry exits two even if the lexical walker would swallow its read error', () => {
    const item = fixture();
    git(item.root, 'rm', 'src/main.ts');
    commit(item.root, 'Missing entry');
    failure(run(item, ['--base', encoded(item.base)]));
  });
});

describe('measure-socket-eager paired compare compatibility', { timeout: 60_000 }, () => {
  function compare(item: Fixture, privateRef?: string) {
    return spawnSync(process.execPath, [MEASURE, '--compare', item.base.web,
      ...(privateRef ? ['--compare-private', privateRef] : [])], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, RV_EAGER_ROOT: item.root, RV_EXTENSIONS_DIR: '', RV_EAGER_ENFORCE: '0' },
    });
  }

  it('without a private ref retains the disk comparison and emits a warning', () => {
    const item = fixture();
    grow(item.privateRoot, 'src/secret.ts', 100);
    const measuredRun = compare(item);
    expect(measuredRun.status, measuredRun.stderr).toBe(0);
    expect(measuredRun.stderr).toContain('Private files come from disk');
    const rows = measuredRun.stdout.trim().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    expect(rows[1]).toMatchObject({ compare: item.base.web, eagerDelta: 0 });
  });

  it('with a private ref reads private baseline files from Git and counts private growth', () => {
    const item = fixture();
    grow(item.privateRoot, 'src/secret.ts', 100);
    const measuredRun = compare(item, item.base.private);
    expect(measuredRun.status, measuredRun.stderr).toBe(0);
    expect(measuredRun.stderr).not.toContain('Private files come from disk');
    const rows = measuredRun.stdout.trim().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    expect(rows[1].eagerDelta).toBeGreaterThan(100);
    const delta = result(run(item, ['--base', encoded(item.base)]));
    expect(rows[1].eagerDelta).toBe(delta.totalDelta);
  });

  it('with an unavailable private ref fails instead of falling back to disk', () => {
    const item = fixture();
    const measuredRun = compare(item, 'missing-private-commit');
    expect(measuredRun.error).toBeUndefined();
    expect(measuredRun.status).not.toBe(0);
    expect(measuredRun.stdout).not.toContain('"compare":');
  });
});
