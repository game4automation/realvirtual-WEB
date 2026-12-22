// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 Phase 3 (SOL #2, contract-plugins rule 2): the maintenance plugin ends a guide
 * on the editor test stop through the CORE runtime (`editor-test-changed`,
 * `runtime.beforeEditorTestEnd`), never by importing the asset editor or its
 * test-session store. Type imports count (plugins rule 2).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '../src/plugins/demo/maintenance-plugin.ts'), 'utf8');

/** Every module specifier: static/type imports, re-exports and dynamic import(). */
function specifiers(src: string): string[] {
  const out: string[] = [];
  const re = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

describe('maintenance-plugin import boundary (plan-2572)', () => {
  it('imports nothing from the asset editor or the private tree', () => {
    const specs = specifiers(source);
    expect(specs.length).toBeGreaterThan(5); // the parser sees the real import list
    const offending = specs.filter((s) =>
      /plugins\/asset-editor|asset-editor\/|test-session-store|in-place-test-session|@rv-private|realvirtual-WebViewer-Private/.test(s));
    expect(offending).toEqual([]);
  });

  it('reaches the test-run end through the core runtime hook and event', () => {
    expect(source).toMatch(/beforeEditorTestEnd/);
    expect(source).toMatch(/'editor-test-changed'/);
  });
});
