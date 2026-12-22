// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-resolver.node.test.ts` — where `@rv-ext` points.
 *
 * One resolver (`scripts/lib/rv-extensions-root.mjs`) feeds the Vite alias, the bare-import
 * resolver, `server.fs.allow`, the HMR full-reload rule and the guard tests' import graph. This
 * file pins its rules on real temp folders (customer layout `../extensions`, checkout
 * `./extensions`, `RV_EXTENSIONS_DIR`, a folder without an entry, a TSX entry) and checks that
 * vite.config.ts and tsconfig.json actually wire the seam (alias, worker pass, fs.allow, the
 * exact `@rv-ext` path with the stub last). Without a folder the core resolves to the stub —
 * the community build has no extension and needs none (tier-boundary 5).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXTENSIONS_DIR_ENV,
  isInsideExtensions,
  resolveExtensionsRoot,
} from '../scripts/lib/rv-extensions-root.mjs';
import { EXT_ALIAS_TARGET, REPO_ROOT, resolveSpec } from './helpers/static-import-graph';

let base: string;
let viteRoot: string;

function write(file: string, text = 'export const plugins = [];\n'): void {
  mkdirSync(resolve(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  // Customer workspace shape: <base>/realvirtual-web (Vite root) next to <base>/extensions.
  base = mkdtempSync(join(tmpdir(), 'rv-ext-resolver-'));
  viteRoot = join(base, 'realvirtual-web');
  mkdirSync(join(viteRoot, 'src', 'ext-stubs'), { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('resolveExtensionsRoot (plan-2329)', () => {
  it('resolves to the stub when no extension folder exists', () => {
    const r = resolveExtensionsRoot({ viteRoot, env: {} });
    expect(r.source).toBe('stub');
    expect(r.root).toBeNull();
    expect(r.entry).toBeNull();
    expect(r.aliasTarget).toBe(resolve(viteRoot, 'src', 'ext-stubs'));
    expect(r.ignored).toEqual([]);
  });

  it('finds the customer layout ../extensions next to the Vite root', () => {
    write(join(base, 'extensions', 'index.ts'));
    const r = resolveExtensionsRoot({ viteRoot, env: {} });
    expect(r.source).toBe('customer-layout');
    expect(r.root).toBe(resolve(base, 'extensions'));
    expect(r.entry).toBe(resolve(base, 'extensions', 'index.ts'));
    expect(r.aliasTarget).toBe(r.root);
  });

  it('finds ./extensions in a plain checkout', () => {
    write(join(viteRoot, 'extensions', 'index.ts'));
    const r = resolveExtensionsRoot({ viteRoot, env: {} });
    expect(r.source).toBe('checkout');
    expect(r.root).toBe(resolve(viteRoot, 'extensions'));
  });

  it('prefers the customer layout over the checkout folder', () => {
    write(join(base, 'extensions', 'index.ts'));
    write(join(viteRoot, 'extensions', 'index.ts'));
    expect(resolveExtensionsRoot({ viteRoot, env: {} }).source).toBe('customer-layout');
  });

  it('accepts a TSX entry', () => {
    write(join(base, 'extensions', 'index.tsx'), 'export const plugins = [];\n');
    expect(resolveExtensionsRoot({ viteRoot, env: {} }).entry).toBe(resolve(base, 'extensions', 'index.tsx'));
  });

  it('skips a folder without index.ts and reports it as ignored', () => {
    write(join(base, 'extensions', 'helper.ts'));
    const r = resolveExtensionsRoot({ viteRoot, env: {} });
    expect(r.source).toBe('stub');
    expect(r.ignored).toEqual([resolve(base, 'extensions')]);
  });

  it('honours RV_EXTENSIONS_DIR (relative to the Vite root, or absolute) before every default', () => {
    write(join(base, 'extensions', 'index.ts'));
    write(join(base, 'elsewhere', 'index.ts'));
    const rel = resolveExtensionsRoot({ viteRoot, env: { [EXTENSIONS_DIR_ENV]: '../elsewhere' } });
    expect(rel.source).toBe('env');
    expect(rel.root).toBe(resolve(base, 'elsewhere'));
    const abs = resolveExtensionsRoot({ viteRoot, env: { [EXTENSIONS_DIR_ENV]: resolve(base, 'elsewhere') } });
    expect(abs.root).toBe(resolve(base, 'elsewhere'));
  });

  it('refuses an RV_EXTENSIONS_DIR without an entry instead of falling back to the stub', () => {
    mkdirSync(join(base, 'empty'), { recursive: true });
    expect(() => resolveExtensionsRoot({ viteRoot, env: { [EXTENSIONS_DIR_ENV]: '../empty' } }))
      .toThrow(/RV_EXTENSIONS_DIR/);
    expect(() => resolveExtensionsRoot({ viteRoot, env: { [EXTENSIONS_DIR_ENV]: '../missing' } }))
      .toThrow(/has no index\.ts/);
  });

  it('ignores a blank RV_EXTENSIONS_DIR', () => {
    expect(resolveExtensionsRoot({ viteRoot, env: { [EXTENSIONS_DIR_ENV]: '  ' } }).source).toBe('stub');
  });

  it('isInsideExtensions matches files below the root only, independent of separators', () => {
    const root = resolve(base, 'extensions');
    expect(isInsideExtensions(join(root, 'plugins', 'a.ts'), root)).toBe(true);
    expect(isInsideExtensions(join(root, 'plugins', 'a.ts').replace(/\//g, '\\'), root)).toBe(true);
    expect(isInsideExtensions(resolve(base, 'extensions-other', 'a.ts'), root)).toBe(false);
    expect(isInsideExtensions(join(viteRoot, 'src', 'main.ts'), root)).toBe(false);
    expect(isInsideExtensions(join(root, 'a.ts'), null)).toBe(false);
  });
});

describe('the seam is wired (plan-2329)', () => {
  const viteConfig = readFileSync(resolve(REPO_ROOT, 'vite.config.ts'), 'utf8');

  it('vite.config.ts aliases @rv-ext through the shared resolver', () => {
    expect(viteConfig).toMatch(/from '\.\/scripts\/lib\/rv-extensions-root\.mjs'/);
    expect(viteConfig).toMatch(/'@rv-ext':\s*EXTENSIONS\.aliasTarget/);
  });

  it('registers the extension resolver for the main AND the worker pass, and allows the folder', () => {
    const plugins = viteConfig.match(/plugins:\s*\[\s*privateResolverPlugin\(\),\s*extensionsResolverPlugin\(\),/);
    expect(plugins, 'main plugin list').not.toBeNull();
    expect(viteConfig).toMatch(/worker:[\s\S]*?plugins:\s*\(\)\s*=>\s*\[privateResolverPlugin\(\),\s*extensionsResolverPlugin\(\)/);
    expect(viteConfig).toMatch(/EXTENSIONS\.root \? \[EXTENSIONS\.root\] : \[\]/);
    expect(viteConfig).toMatch(/handleHotUpdate[\s\S]*?full-reload/);
  });

  it('tsconfig.json maps the exact @rv-ext and @rv-ext/*, the stub last', () => {
    const tsconfig = JSON.parse(readFileSync(resolve(REPO_ROOT, 'tsconfig.json'), 'utf8')) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    const exact = tsconfig.compilerOptions.paths['@rv-ext'];
    const sub = tsconfig.compilerOptions.paths['@rv-ext/*'];
    expect(exact?.[0]).toBe('../extensions/index.ts');
    expect(exact?.[exact.length - 1]).toBe('src/ext-stubs/index.ts');
    expect(sub?.[sub.length - 1]).toBe('src/ext-stubs/*');
  });

  it('npm run typecheck (tsconfig.full.json) type-checks the customer-extension example', () => {
    // tsconfig.full.json carries comments (JSONC): read the include list textually.
    const full = readFileSync(resolve(REPO_ROOT, 'tsconfig.full.json'), 'utf8');
    const include = /"include"\s*:\s*\[([\s\S]*?)\]/.exec(full)?.[1] ?? '';
    expect(include).toMatch(/"examples\/customer-extension"/);
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.typecheck).toContain('-p tsconfig.full.json');
  });

  // A developer checkout with its own extension folder (or RV_EXTENSIONS_DIR) skips this one.
  const hasLocalExtension = resolveExtensionsRoot({ viteRoot: REPO_ROOT }).root !== null;
  it.skipIf(hasLocalExtension)('without a folder the core resolves @rv-ext to the typed stub (tier-boundary 5)', () => {
    expect(EXT_ALIAS_TARGET).toBe(resolve(REPO_ROOT, 'src', 'ext-stubs'));
    expect(resolveSpec(resolve(REPO_ROOT, 'src', 'main.ts'), '@rv-ext'))
      .toBe(resolve(REPO_ROOT, 'src', 'ext-stubs', 'index.ts'));
  });
});
