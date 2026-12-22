// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2364 Phase 4: the inventory only shrinks (bundle-eager-imports style).
 * New tracked source files above 2000 lines fail; pinned files get +20 lines of tolerance.
 * Policy (c): a reduction beyond tolerance, or a file reaching <= limit, prints a hint.
 * A shrink of strictly MORE than 200 lines fails until the fixture is lowered with
 * `node scripts/file-size-ratchet.mjs --write`; exactly 200 passes. Count below-limit
 * files too for this comparison, so crossing 2000 cannot hide a large reduction.
 * Deleted/empty files count as zero, with the same rule. --write never raises/adds pins,
 * even within tolerance. Private has its own fixture and is skipped when absent.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compare, countLines, listCandidateFiles, measure, type Baseline } from '../scripts/lib/file-size-ratchet.mjs';
import WEB from './fixtures/file-size-ratchet.json';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const TREE_SCAN_TIMEOUT_MS = 30_000;
const syntheticBaseline = (files: Record<string, number> = {}): Baseline => ({
  limit: 2000, tolerance: 20, takenAt: {}, files,
});

function checkRepo(root: string, baseline: Baseline): void {
  const measured = measure(root, 0);
  // Already measured; these hints need no extra walk or reads.
  for (const [path, pinned] of Object.entries(baseline.files)) {
    const lines = measured[path] ?? 0;
    if (lines <= baseline.limit || lines < pinned - baseline.tolerance) {
      console.info(`[line ratchet] ${path}: ${pinned} -> ${lines}; run node scripts/file-size-ratchet.mjs --write`);
    }
  }
  const violations = compare(baseline, measured);
  expect(violations, violations.join('\n')).toEqual([]);
}

describe('file-size ratchet (plan-2364)', () => {
  it('counts empty files, CRLF, trailing newlines and unterminated lines', () => {
    for (const [text, lines] of [
      ['', 0], ['one', 1], ['one\n', 1], ['one\r\n', 1],
      ['one\r\ntwo', 2], ['one\r\ntwo\r\n', 2],
      ['\n', 1], ['\r\n\r\n', 2], ['one\n\n', 2], ['one\rtwo', 1],
    ] as const) expect(countLines(text), JSON.stringify(text)).toBe(lines);
  });

  it('rejects new over-limit files, while accepting exactly the limit', () => {
    expect(compare(syntheticBaseline(), { 'small.ts': 2000 })).toEqual([]);
    expect(compare(syntheticBaseline(), { 'large.ts': 2001 })).toEqual([
      'large.ts: new file above 2000 lines (2001); split it',
    ]);
  });

  it('allows unchanged pins and growth up to tolerance, but not one line more', () => {
    const baseline = syntheticBaseline({ 'large.ts': 2500 });
    for (const lines of [2500, 2520]) expect(compare(baseline, { 'large.ts': lines })).toEqual([]);
    expect(compare(baseline, { 'large.ts': 2521 })).toHaveLength(1);
    expect(baseline.files).toEqual({ 'large.ts': 2500 });
  });

  it('requires lowering only after more than 200 lines, including below-limit and deleted files', () => {
    const baseline = syntheticBaseline({ 'large.ts': 2201 });
    for (const lines of [2180, 2001]) expect(compare(baseline, { 'large.ts': lines })).toEqual([]);
    const reductions: Record<string, number>[] = [{ 'large.ts': 2000 }, { 'large.ts': 100 }, {}];
    for (const measured of reductions) {
      const violations = compare(baseline, measured);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('--write');
    }
    expect(compare(syntheticBaseline({ 'large.ts': 2010 }), { 'large.ts': 1990 })).toEqual([]);
  });

  it('detects a synthetic tracked over-limit file and applies the exact candidate scope', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'rv-line-ratchet-'));
    try {
      execFileSync('git', ['init', '--quiet', root]);
      const included = ['src/large.ts', 'src/nested/spikes/keep.ts', 'src/nested/archive/keep.ts',
        'src/types.d.mts', ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map(ext => `src/code.${ext}`)];
      const excluded = ['src/types.d.ts', 'src/code.min.js', 'src/readme.md', 'spikes/root.ts', 'archive/root.ts',
        ...['node_modules', 'dist', 'dist-embed', 'public', 'vendor', 'third-party', 'third_party', 'thirdparty', 'generated', 'coverage']
          .map(segment => `src/${segment}/skip.ts`)];
      for (const path of [...included, ...excluded, 'untracked.ts']) {
        const file = resolve(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'x\r\n'.repeat(path === 'src/large.ts' || path === 'untracked.ts' ? 2001 : 1));
      }
      // Index paths only; no commit and no changes to the real repo's index.
      execFileSync('git', ['-C', root, 'add', '--force', '--', ...included, ...excluded]);
      expect(listCandidateFiles(root)).toEqual(included.sort());
      const measured = measure(root);
      expect(measured).toEqual({ 'src/large.ts': 2001 });
      expect(compare(syntheticBaseline(), measured)).toHaveLength(1);
      rmSync(resolve(root, 'src/large.ts'));
      expect(measure(root)).toEqual({});
    } finally {
      if (dirname(root) !== resolve(tmpdir())) throw new Error(`Unexpected temporary path: ${root}`);
      rmSync(root, { recursive: true, force: true });
    }
  }, TREE_SCAN_TIMEOUT_MS);

  it('CLI lowers/removes pins, refuses any growth or new large file, and skips absent siblings', () => {
    const parent = mkdtempSync(resolve(tmpdir(), 'rv-line-ratchet-cli-'));
    const root = resolve(parent, 'web');
    try {
      execFileSync('git', ['init', '--quiet', root]);
      mkdirSync(resolve(root, 'scripts/lib'), { recursive: true });
      mkdirSync(resolve(root, 'tests/fixtures'), { recursive: true });
      for (const path of ['scripts/file-size-ratchet.mjs', 'scripts/lib/file-size-ratchet.mjs']) {
        copyFileSync(resolve(ROOT, path), resolve(root, path));
      }
      const fixture = resolve(root, 'tests/fixtures/file-size-ratchet.json');
      const large = resolve(root, 'large.ts');
      const small = resolve(root, 'small.ts');
      writeFileSync(fixture, JSON.stringify(syntheticBaseline({ 'large.ts': 2600, 'small.ts': 2050 })));
      writeFileSync(large, 'x\n'.repeat(2399));
      writeFileSync(small, 'x\n'.repeat(1990));
      execFileSync('git', ['-C', root, 'add', '--', 'large.ts', 'small.ts']);
      const run = (...args: string[]) => spawnSync(process.execPath, [resolve(root, 'scripts/file-size-ratchet.mjs'), ...args], { encoding: 'utf8' });
      const stale = run();
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('--write');
      const lowered = run('--write');
      expect(lowered.status, lowered.stderr).toBe(0);
      expect(lowered.stdout).toContain('Private: skipped');
      expect(JSON.parse(readFileSync(fixture, 'utf8')).files).toEqual({ 'large.ts': 2399 });
      const saved = readFileSync(fixture, 'utf8');
      expect(run('--write').status).toBe(0);
      expect(readFileSync(fixture, 'utf8')).toBe(saved);

      writeFileSync(large, 'x\n'.repeat(2400));
      expect(run().status).toBe(0); // One line is within test tolerance.
      const growth = run('--write');
      expect(growth.status).toBe(1);
      expect(growth.stderr).toContain('refusing to raise');
      expect(readFileSync(fixture, 'utf8')).toBe(saved);

      writeFileSync(large, 'x\n'.repeat(2390));
      writeFileSync(small, 'x\n'.repeat(2001));
      const added = run('--write');
      expect(added.status).toBe(1);
      expect(added.stderr).toContain('new file above 2000');
      expect(readFileSync(fixture, 'utf8')).toBe(saved); // No partial lowering, either.
    } finally {
      if (dirname(parent) !== resolve(tmpdir())) throw new Error(`Unexpected temporary path: ${parent}`);
      rmSync(parent, { recursive: true, force: true });
    }
  }, TREE_SCAN_TIMEOUT_MS);

  it('WEB stays inside its current baseline', () => {
    checkRepo(ROOT, WEB);
  }, TREE_SCAN_TIMEOUT_MS);

  it.skipIf(!existsSync(resolve(PRIVATE, '.git')))('Private stays inside its own baseline when present', () => {
    const baseline = JSON.parse(readFileSync(resolve(PRIVATE, 'tests/fixtures/file-size-ratchet.json'), 'utf8')) as Baseline;
    checkRepo(PRIVATE, baseline);
  }, TREE_SCAN_TIMEOUT_MS);
});
