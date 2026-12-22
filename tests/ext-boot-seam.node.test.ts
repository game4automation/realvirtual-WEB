// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 — guard of the customer-extension boot seam (the contract exception in
 * plugins 9 and tier-boundary 7).
 *
 * The exception is narrow, and this guard checks exactly its import form — nothing more:
 *  - `main.ts` reaches `@rv-ext` ONLY through one awaited dynamic `import('@rv-ext')`,
 *    and the loader module only through `await import('./core/rv-extension-loader')`;
 *  - no file in the eager graph of `main.ts` imports `@rv-ext` (or the loader) statically,
 *    so the extension is its own chunk and never part of the boot set;
 *  - no other `src/` file imports `@rv-ext` at all (one seam, no precedent);
 *  - the seam sits AFTER `registerPrivatePlugins` and BEFORE the first model load, so
 *    component schemas exist before prepare and bake;
 *  - the typed stub carries no value import.
 * What a customer's extension costs at startup is deliberately NOT guarded here.
 */

import { readMainBootSources, mainBootOrderProblems } from './helpers/main-boot-sources';
const mainBootSources = readMainBootSources();
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dynamicSpecifiers,
  eagerGraph,
  isExtensionSpecifier,
  norm,
  REPO_ROOT,
  staticSpecifiers,
} from './helpers/static-import-graph';

const MAIN = resolve(REPO_ROOT, 'src', 'main.ts');
const STUB = resolve(REPO_ROOT, 'src', 'ext-stubs', 'index.ts');
const LOADER_SPEC = './core/rv-extension-loader';

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...srcFiles(p));
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('customer extension boot seam (plugins 9 / tier-boundary 7 exception)', () => {
  const mainText = mainBootSources.main;

  it('main.ts imports @rv-ext exactly once, dynamically', () => {
    expect(dynamicSpecifiers(mainText).filter(isExtensionSpecifier)).toEqual(['@rv-ext']);
    expect(staticSpecifiers(mainText).filter(isExtensionSpecifier)).toEqual([]);
    expect(dynamicSpecifiers(mainText)).toContain(LOADER_SPEC);
    expect(staticSpecifiers(mainText)).not.toContain(LOADER_SPEC);
  });

  it('no file of the eager startup graph imports @rv-ext or the loader statically', () => {
    const graph = [...eagerGraph(MAIN)];
    expect(graph.length).toBeGreaterThan(100);
    const offenders = graph.filter((f) => staticSpecifiers(readFileSync(f, 'utf8')).some(isExtensionSpecifier));
    expect(offenders.map(norm)).toEqual([]);
    expect(graph.map(norm).some((f) => f.endsWith('src/core/rv-extension-loader.ts')),
      'rv-extension-loader.ts leaked into startup').toBe(false);
    expect(graph.map(norm).some((f) => f.endsWith('src/ext-stubs/index.ts')),
      'the @rv-ext stub leaked into startup').toBe(false);
  });

  it('main.ts is the only src/ file that names @rv-ext', () => {
    const users = srcFiles(resolve(REPO_ROOT, 'src'))
      .filter((f) => {
        const text = readFileSync(f, 'utf8');
        return [...staticSpecifiers(text), ...dynamicSpecifiers(text)].some(isExtensionSpecifier);
      })
      .map(norm);
    expect(users).toEqual([norm(MAIN)]);
  });

  it('the seam is awaited after registerPrivatePlugins and before any model load call', () => {
    // Comments out, so prose that mentions loadModel does not count as a call.
    const code = mainText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
    const privateAt = code.indexOf('await registerPrivatePlugins(viewer);');
    const seamAt = code.indexOf("await loadCustomerExtensions(viewer, () => import('@rv-ext'));");
    expect(privateAt).toBeGreaterThan(0);
    expect(seamAt, 'the awaited seam call').toBeGreaterThan(privateAt);
    expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-load-model.ts","async function loadModel("],
    ["src/boot/boot-start-model.ts","await sceneStore.openModelUrl(finalUrl, label, { openContext, intent: urlModel ? 'explicit' : 'resume' });"],
    ["src/boot/boot-start-model.ts","await bootSharedGlb(viewer, urlGlb"],
  ])).toEqual([]);
  });

  it('the typed stub has no value import and exports an empty factory list', () => {
    const stub = readFileSync(STUB, 'utf8');
    expect(staticSpecifiers(stub)).toEqual([]);
    expect(dynamicSpecifiers(stub)).toEqual([]);
    expect(stub).toMatch(/export const plugins: readonly RVExtensionPluginFactory\[\] = \[\];/);
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [])).toEqual([]);
});
