// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  heapMbFromPackageJson,
  nodeOptionsTokens,
  typecheckHeapMb,
  withHeapNodeOptions,
} from '../scripts/_node-heap.mjs';

// precheck-community's tsc died with "JavaScript heap out of memory" on the default heap.
// It now takes the heap of `npm run typecheck` from package.json (one definition) and hands
// it to its tsc/build children via NODE_OPTIONS, extending a caller's NODE_OPTIONS.

const PKG_URL = new URL('../package.json', import.meta.url);

describe('_node-heap: heap size from the typecheck script', () => {
  it('reads the value npm run typecheck uses', () => {
    const pkg = JSON.parse(readFileSync(PKG_URL, 'utf8'));
    const m = /--max-old-space-size=(\d+)/.exec(pkg.scripts.typecheck);
    expect(m).not.toBeNull();
    expect(typecheckHeapMb(PKG_URL)).toBe(Number(m![1]));
    expect(typecheckHeapMb(PKG_URL)).toBeGreaterThan(2048);
  });

  it('throws instead of falling back to the default heap', () => {
    expect(() => heapMbFromPackageJson({ scripts: {} })).toThrow(/typecheck/);
    expect(() => heapMbFromPackageJson({ scripts: { typecheck: 'tsc --noEmit' } }))
      .toThrow(/max-old-space-size/);
  });
});

describe('_node-heap: NODE_OPTIONS composition', () => {
  it('sets the flag when the caller has no NODE_OPTIONS', () => {
    expect(withHeapNodeOptions(undefined, 8192)).toBe('--max-old-space-size=8192');
    expect(withHeapNodeOptions('  ', 8192)).toBe('--max-old-space-size=8192');
  });

  it('extends a caller NODE_OPTIONS instead of replacing it', () => {
    expect(withHeapNodeOptions('--enable-source-maps', 8192))
      .toBe('--enable-source-maps --max-old-space-size=8192');
  });

  it('keeps a heap size the caller already chose', () => {
    expect(withHeapNodeOptions('--max-old-space-size=12000 --trace-warnings', 8192))
      .toBe('--max-old-space-size=12000 --trace-warnings');
    expect(withHeapNodeOptions('--max_old_space_size=12000', 8192))
      .toBe('--max_old_space_size=12000');
    expect(withHeapNodeOptions('--max-old-space-size="12000"', 8192))
      .toBe('--max-old-space-size="12000"');
    expect(withHeapNodeOptions('--max-old-space-size 12000', 8192))
      .toBe('--max-old-space-size 12000');
  });

  it('keeps a heap size inside a quoted option', () => {
    expect(withHeapNodeOptions('"--max-old-space-size=12000"', 8192))
      .toBe('"--max-old-space-size=12000"');
  });

  it('does not take a heap flag embedded in another option as a heap setting', () => {
    expect(withHeapNodeOptions('--title=worker--max-old-space-size=12000', 8192))
      .toBe('--title=worker--max-old-space-size=12000 --max-old-space-size=8192');
    expect(withHeapNodeOptions('--title="worker --max-old-space-size=12000 pool"', 8192))
      .toBe('--title="worker --max-old-space-size=12000 pool" --max-old-space-size=8192');
  });

  it('tokenizes NODE_OPTIONS like Node (quotes group, backslash escapes inside quotes)', () => {
    expect(nodeOptionsTokens('  --a  "--b c" --d="e \\" f" ""  ')).toEqual(['--a', '--b c', '--d=e " f']);
  });

  it('splits only on spaces: a tab stays inside the option, as in Node', () => {
    expect(nodeOptionsTokens('--title=worker\t--max-old-space-size=12000'))
      .toEqual(['--title=worker\t--max-old-space-size=12000']);
    expect(withHeapNodeOptions('--title=worker\t--max-old-space-size=12000', 8192))
      .toBe('--title=worker\t--max-old-space-size=12000 --max-old-space-size=8192');
  });

  it('reads the underscore spelling from a typecheck script too', () => {
    expect(heapMbFromPackageJson({ scripts: { typecheck: 'node --max_old_space_size=6144 tsc' } }))
      .toBe(6144);
  });
});

describe('precheck-community wiring', () => {
  const src = readFileSync(new URL('../scripts/precheck-community.mjs', import.meta.url), 'utf8');

  it('reads the heap from package.json, not a hard-coded number', () => {
    expect(src).toContain("from './_node-heap.mjs'");
    expect(src).toMatch(/typecheckHeapMb\(new URL\('\.\.\/package\.json', import\.meta\.url\)\)/);
    expect(src).toMatch(/withHeapNodeOptions\(process\.env\.NODE_OPTIONS,/);
    expect(src).not.toMatch(/max-old-space-size=\d/);
  });

  it('passes the heap env to the tsc and build steps', () => {
    expect(src).toMatch(/\['TypeScript \(tsc --noEmit\)', 'npx tsc --noEmit', HEAP_ENV\]/);
    expect(src).toMatch(/\['Production build \(stubs active\)', 'npm run build', HEAP_ENV\]/);
  });
});
