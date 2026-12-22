// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Guard for the UI-surfaces contract (Private `.contracts/contract-ui-surfaces.md`,
 * rules 1 and 2).
 *
 * Rule 1: a layout position exists only as a `UISlot` member AND a row of the
 * contract's slot table — this test fails when the union in `src/core/rv-ui-plugin.ts`
 * and the table diverge in either direction.
 *
 * Rule 2 (legacy inventory): the slots the contract lists with host `none` are exactly
 * the slots no source file renders (`SlotRenderer slot=`, `useSlot(`,
 * `getSlotComponents(`). A new host-less slot fails; giving a legacy slot a host fails
 * until its row names the host, so the inventory only shrinks.
 *
 * Source scan only (node mode); reads the Private sibling, so it is a private-dependent
 * test (`tests/private-dependent-tests.json`).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const contractPath = resolve(root, '..', 'realvirtual-WebViewer-Private~', '.contracts', 'contract-ui-surfaces.md');
const unionPath = join(root, 'src', 'core', 'rv-ui-plugin.ts');

/** Members of `export type UISlot = …;` — comments stripped first (they contain `;`). */
function parseUISlotUnion(source: string): string[] {
  const start = source.indexOf('export type UISlot =');
  if (start < 0) throw new Error('UISlot union not found');
  const tail = source.slice(start + 'export type UISlot ='.length)
    .split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, '')).join('\n');
  const body = tail.slice(0, tail.indexOf(';'));
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

/** Rows of the contract's "### Layout slots" table: name → host cell. */
function parseSlotTable(markdown: string): Map<string, string> {
  const lines = markdown.split(/\r?\n/);
  const at = lines.findIndex((l) => /^###\s+Layout slots\b/.test(l));
  if (at < 0) throw new Error('"### Layout slots" table not found in the contract');
  const rows = new Map<string, string>();
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(line)) break;
    const m = /^\|\s*`([^`]+)`\s*\|([^|]*)\|/.exec(line);
    if (!m) continue;
    if (rows.has(m[1])) throw new Error(`slot ${m[1]} listed twice in the contract`);
    rows.set(m[1], m[2].trim());
  }
  return rows;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

/** Slots some source file renders (public and Private `src/`). */
function renderedSlots(): Set<string> {
  const dirs = [join(root, 'src'), resolve(root, '..', 'realvirtual-WebViewer-Private~', 'src')];
  const re = /(?:SlotRenderer\s+slot=|useSlot\(|getSlotComponents\()\s*['"]([a-z-]+)['"]/g;
  const found = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of sourceFiles(dir)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(re)) found.add(m[1]);
    }
  }
  return found;
}

describe.skipIf(!existsSync(contractPath))('UI surfaces contract — slot table matches the UISlot union', () => {
  const union = parseUISlotUnion(readFileSync(unionPath, 'utf8'));
  const table = parseSlotTable(readFileSync(contractPath, 'utf8'));

  it('parses a non-trivial union and table', () => {
    expect(union.length).toBeGreaterThan(5);
    expect(table.size).toBeGreaterThan(5);
  });

  it('every UISlot member has a row in the contract (rule 1)', () => {
    expect(union.filter((s) => !table.has(s))).toEqual([]);
  });

  it('every contract row is a UISlot member (rule 1)', () => {
    expect([...table.keys()].filter((s) => !union.includes(s))).toEqual([]);
  });

  it('host-less slots in the contract are exactly the slots no source renders (rule 2 legacy)', () => {
    const rendered = renderedSlots();
    const hostless = [...table].filter(([, host]) => host === 'none').map(([s]) => s).sort();
    const unrendered = union.filter((s) => !rendered.has(s)).sort();
    expect(unrendered).toEqual(hostless);
  });
});

describe('UI surfaces contract — parsers', () => {
  it('strips comments that contain semicolons before cutting the union', () => {
    const src = "export type UISlot =\r\n  | 'a' // x; y\r\n  | 'b'; // z\r\nexport const q = 'c';";
    expect(parseUISlotUnion(src)).toEqual(['a', 'b']);
  });

  it('reads only the Layout slots table', () => {
    const md = '### Layout slots (`UISlot`)\n| S | H |\n|---|---|\n| `a` | `X` |\n| `b` | none |\n### Other\n| `c` | y |\n';
    expect([...parseSlotTable(md)]).toEqual([['a', '`X`'], ['b', 'none']]);
  });
});
