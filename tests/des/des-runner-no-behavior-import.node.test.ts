// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function runtimeModuleSpecifiers(source: string): string[] {
  // Include re-exports, side-effect imports and dynamic imports; type-only declarations are erased.
  return [...source.matchAll(/(?:^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/gm)]
    .map((m) => m[1]);
}

/**
 * The DES runner must not import a behaviour module. Behaviour modules register their definition
 * and name patterns (`models: ['*Source*']`) as a module side effect; loading one with every runner
 * makes it bind nodes by name that already carry a specific component ("Pallet Source" got a second
 * source instance). Shared seams live in `behaviors/_shared/` and must stay side-effect free.
 */
describe('des-runner imports', () => {
  const runner = readFileSync(resolve(__dirname, '../../src/plugins/des/des-runner.ts'), 'utf8');
  const specs = runtimeModuleSpecifiers(runner).filter((s) => s.includes('behaviors/'));

  it.each([
    ["export { Agv } from '../Agv';", ['../Agv']],
    ["export * from '../Agv';", ['../Agv']],
    ["export * as Agv from '../Agv';", ['../Agv']],
    ["export type { AgvSelf } from '../Agv';", []],
    ["import type { AgvSelf } from '../Agv';", []],
    ["import { x } from '../Agv';", ['../Agv']],
    ["export { Agv } from '../../behaviors/Agv';", ['../../behaviors/Agv']],
    ["export * from '../../behaviors/Agv';", ['../../behaviors/Agv']],
    ["export * as Agv from '../../behaviors/Agv';", ['../../behaviors/Agv']],
  ])('detects runtime module references in %s', (source, expected) => {
    expect(runtimeModuleSpecifiers(source)).toEqual(expected);
  });

  it('imports nothing from behaviors/ except behaviors/_shared/', () => {
    // LOP #473 retired the last known debt (`behaviors/Agv`, now `_shared/agv-snapshot-self`).
    expect(specs.filter((s) => !s.includes('behaviors/_shared/'))).toEqual([]);
  });

  it('the _shared seams it loads reach behaviour modules only through type imports', () => {
    const shared = [...new Set(specs.filter((s) => s.includes('behaviors/_shared/')))];
    expect(shared.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const spec of shared) {
      const file = resolve(__dirname, '../../src/plugins/des', `${spec}.ts`);
      const text = readFileSync(file, 'utf8');
      // Runtime imports and re-exports of sibling behaviours load defineLibraryComponent again.
      for (const target of runtimeModuleSpecifiers(text)) {
        if (/^\.\.\/[A-Z][^'"/]*$/.test(target)) bad.push(`${spec} -> ${target}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
