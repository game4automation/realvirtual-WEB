// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2364 — the guards that name a large source file as a PATH are inventoried and pinned.
 *
 * `rv-viewer.ts`, `main.ts`, `ConnectPanel.tsx` and `connect-store.ts` are being split. About
 * seventy tests read one of them as text. When a block moves to another file, a guard that
 * asserts a construct is PRESENT fails and gets noticed; a guard that asserts something is ABSENT
 * keeps passing while it no longer looks at the code it was written for. This test makes both
 * cases visible at the moment of the move:
 *
 *  1. the set of guards equals the fixture — a new guard, or one that stopped naming its file,
 *     is a deliberate fixture change;
 *     measured fields (including reads, assertsAbsence and anchors) must also match;
 *  2. every file a guard is recorded to scan exists, and the guard names it;
 *  3. every anchor (a string the guard pins with `toContain`) is still found in the files the
 *     guard scans — an anchor with zero hits means its construct moved;
 *  4. a guard that asserts absence scans every file its target has been split into, unless the
 *     fixture names the block it governs (`governs`) and that block is still in its scan files.
 *     This is the case no anchor can catch: `not.toMatch` on the old file passes forever.
 *
 * Fix a failure by re-pointing the guard and running
 * `node scripts/source-text-guard-inventory.mjs --write`. It is not a behaviour test: it says
 * nothing about what the guards assert, only that they still look where the code is.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertsAbsence, buildInventory, destinationFiles, discoverGuards, guardNamesScan, targetLiterals, TARGETS } from '../scripts/lib/source-text-guards.mjs';
import INVENTORY from './fixtures/source-text-guard-inventory.json';

const ROOT = resolve(__dirname, '..');
const key = (g: { guard: string; target: string }): string => `${g.guard} -> ${g.target}`;
const lf = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

interface Entry {
  guard: string; target: string; reads: 'raw-import' | 'path'; role: string;
  scans: string[]; assertsAbsence: boolean; governs: string[]; anchors: string[];
}
const entries = INVENTORY.guards as Entry[];

// discoverGuards() scans the whole tests/ tree of both repos: ~0.3 s on a fast machine, but
// over the 5 s default on the 6-core test machine under a parallel suite.
const TREE_SCAN_TIMEOUT_MS = 30_000;

describe('source-text guard inventory (plan-2364)', () => {
  it.each(['toContain', 'toMatch'])('attributes not.%s to its source read, including split destinations', (matcher) => {
    const guard = (path: string) => `
      import { readFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      const text = readFileSync(resolve(ROOT, '${path}'), 'utf8');
      expect(text).not.${matcher}('forbidden');
    `;
    const cases = [
      ['src/main.ts', 'src/boot/arbitrary-phase.ts'],
      ['src/core/rv-viewer.ts', 'src/core/viewer/arbitrary-controller.ts'],
      ['src/core/hmi/ConnectPanel.tsx', 'src/core/hmi/connect/fields/arbitrary-field.tsx'],
      ['src/core/hmi/connect-store.ts', 'src/core/hmi/connect-rest.ts'],
      ['src/core/hmi/connect-store.ts', 'src/core/hmi/rv-connect-interface-normalize.ts'],
    ];
    for (const [target, destination] of cases) {
      for (const path of [target, destination]) {
        for (const other of TARGETS) expect(assertsAbsence(guard(path), other.id), `${path} -> ${other.id}`).toBe(other.id === target);
      }
    }
    for (const target of TARGETS) expect(assertsAbsence(guard('src/unrelated.ts'), target.id)).toBe(false);
  });

  it('keeps unresolved, mutable, shadowed and mixed absence inputs conservative', () => {
    const imports = "import { readFileSync } from 'node:fs'; import { resolve } from 'node:path';";
    const unrelated = "const text = readFileSync(resolve(ROOT, 'src/unrelated.ts'), 'utf8');";
    const guards = [
      "expect(readSources()).not.toContain('forbidden');",
      "const text = readFileSync(resolve(ROOT, file), 'utf8'); expect(text).not.toMatch(/forbidden/);",
      unrelated.replace('const', 'let') + "expect(text).not.toContain('forbidden');",
      unrelated + "function check(text) { expect(text).not.toContain('forbidden'); }",
      unrelated + "function check() { const text = readSources(); expect(text).not.toContain('forbidden'); }",
      unrelated + "expect(text).not.toContain('forbidden'); expect(other).not.toMatch(/forbidden/);",
      "const { text } = readSources(); expect(text).not.toContain('forbidden');",
    ];
    for (const guard of guards) {
      for (const target of TARGETS) expect(assertsAbsence(imports + guard, target.id), guard).toBe(true);
    }
  });

  it('ignores assertion text in comments and strings and accepts aliased direct readers', () => {
    const comment = "// expect(text).not.toContain('forbidden');";
    const quoted = 'const example = "expect(text).not.toMatch(/forbidden/)";';
    const aliased = `
      import { readFileSync as read } from 'node:fs';
      import { join as path } from 'node:path';
      const source = read(path(ROOT, 'src', 'boot', 'another-phase.ts'), 'utf8');
      expect(source, 'protocol import').not.toMatch(/forbidden/);
    `;
    for (const target of TARGETS) {
      expect(assertsAbsence(comment + '\n' + quoted, target.id)).toBe(false);
      expect(assertsAbsence(aliased, target.id)).toBe(target.id === 'src/main.ts');
    }
  });

  it('recognizes shared main readers and browser raw globs as scans of every boot module', () => {
    const readers = [
      "import { readMainBootSources } from './helpers/main-boot-sources';",
      "import.meta.glob('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true })",
    ];
    for (const reader of readers) {
      expect(targetLiterals(reader).some(hit => hit.target === 'src/main.ts')).toBe(true);
      for (const file of destinationFiles(ROOT, 'src/main.ts')) expect(guardNamesScan(reader, file), file).toBe(true);
    }
  });

  it('recognizes panel readers and recursive browser globs as scans of every component and field family', () => {
    const readers = [
      "import { readConnectPanelSources } from './helpers/connect-panel-sources';",
      "import.meta.glob<string>('../src/core/hmi/connect/**/*.{ts,tsx}', { eager: true, query: '?raw', import: 'default' })",
    ];
    for (const reader of readers) {
      expect(targetLiterals(reader).some(hit => hit.target === 'src/core/hmi/ConnectPanel.tsx')).toBe(true);
      for (const file of destinationFiles(ROOT, 'src/core/hmi/ConnectPanel.tsx')) expect(guardNamesScan(reader, file), file).toBe(true);
    }
  });

  it('finds guards at all — an empty discovery is a broken walk, not a clean tree', () => {
    expect(discoverGuards(ROOT).length).toBeGreaterThan(50);
    for (const t of TARGETS) {
      expect(entries.some((e) => e.target === t.id && e.role === 'guard'), `no guard recorded for ${t.id}`).toBe(true);
    }
  }, TREE_SCAN_TIMEOUT_MS);

  it('the guards that name a split target are exactly the recorded ones', () => {
    const found = discoverGuards(ROOT).map(key).sort();
    const recorded = entries.map(key).sort();
    expect(
      found,
      'a guard names one of the split targets and is not in the inventory (or the other way round) — '
      + 'run `node scripts/source-text-guard-inventory.mjs --write` and review the diff',
    ).toEqual(recorded);
  }, TREE_SCAN_TIMEOUT_MS);

  it('every measured field matches the committed inventory', () => {
    expect(
      buildInventory(ROOT, entries),
      'measured inventory differs — run `node scripts/source-text-guard-inventory.mjs --write` and review the diff',
    ).toEqual(entries);
  }, TREE_SCAN_TIMEOUT_MS);

  it('every recorded scan file exists and is named by its guard', () => {
    const problems: string[] = [];
    for (const e of entries) {
      if (e.role !== 'guard') continue;
      expect(e.scans.length, `${key(e)} scans nothing`).toBeGreaterThan(0);
      const guardText = lf(e.guard);
      for (const file of e.scans) {
        if (!existsSync(resolve(ROOT, file))) problems.push(`${key(e)}: scan file ${file} does not exist`);
        // Shared readers and globs discover controller paths at runtime.
        const base = file.split('/').pop()!;
        if (!guardNamesScan(guardText, file)) problems.push(`${key(e)}: recorded to scan ${file}, but never names ${base}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('every anchor still has a hit in the files its guard scans', () => {
    const gone: string[] = [];
    for (const e of entries) {
      if (e.role !== 'guard' || e.anchors.length === 0) continue;
      const text = e.scans.filter((f) => existsSync(resolve(ROOT, f))).map(lf).join('\n');
      for (const anchor of e.anchors) {
        if (!text.includes(anchor)) gone.push(`${key(e)}: ${JSON.stringify(anchor.slice(0, 90))}`);
      }
    }
    expect(
      gone,
      'these constructs left the file their guard reads. Re-point the guard to the new file, add that '
      + 'file to `scans`, and for a guard with assertsAbsence prove it by injecting the forbidden construct',
    ).toEqual([]);
  });

  it('a guard that asserts absence covers every file its target was split into', () => {
    const blind: string[] = [];
    for (const e of entries) {
      if (e.role !== 'guard' || !e.assertsAbsence) continue;
      if (e.governs.length > 0) {
        // The guard is about one block: that block must still be where the guard looks.
        const text = e.scans.filter((f) => existsSync(resolve(ROOT, f))).map(lf).join('\n');
        for (const mark of e.governs) {
          if (!text.includes(mark)) blind.push(`${key(e)}: governed block ${JSON.stringify(mark.slice(0, 80))} is not in its scan files`);
        }
        continue;
      }
      for (const file of destinationFiles(ROOT, e.target)) {
        if (!e.scans.includes(file)) blind.push(`${key(e)}: asserts absence over ${e.target} but does not scan ${file}`);
      }
    }
    expect(
      blind,
      'an absence guard keeps passing on the old file while its code lives in a new one. Make the guard '
      + 'read the new file and add it to `scans`, or record the block it is about in `governs`',
    ).toEqual([]);
  });
});
