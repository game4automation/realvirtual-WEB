// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2674 F5/F10 (9.1, 9.3) — drift guard of the generated feature indices.
 *
 * `src/features/core-features.index.ts` is generated from the `// @feature-index core <order>`
 * markers of `src/features/*.register.ts` (scripts/gen-feature-index.mjs). Checked both ways:
 * every marked register file is in the index, every index entry has its file and marker, the
 * order follows the markers, no feature id is declared twice. The core host calls the index and
 * keeps no hand list beside it (D6 = C, plan-2703); at run time it declares exactly the index
 * sequence. The private indices: feature-index-private.node.test.ts.
 * Fix for every red here: `npm run gen:feature-index`.
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_INDEX_FILE, FeatureIndexError, collectCoreEntries, parseCoreIndex, parseCoreMarker,
  partitionPrivateEntries, renderCoreIndex, renderPrivateCustomerIndex, renderPrivateInternalIndex,
} from '../scripts/lib/feature-index.mjs';
import { readRegisterFiles, renderFeatureIndices, staleReasons } from '../scripts/gen-feature-index.mjs';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { CORE_FEATURES } from '../src/features/core-features.index';
import { assertHostCallsCoreIndex } from './helpers/feature-host-sequence';
import { withCoreFeatures } from '../src/core/rv-viewer-features';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(ROOT, 'scripts/gen-feature-index.mjs');
const HOST = 'src/core/rv-viewer-features.ts';
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

describe('core feature index is current (run: npm run gen:feature-index)', () => {
  it('--check exits 0', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8' });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain('feature index ok · core ');
  });

  it('the file on disk equals the generator output (LF-normalized)', () => {
    const [core] = renderFeatureIndices(ROOT, null);
    expect(read(CORE_INDEX_FILE)).toBe(core.text);
  });

  it('every marked register file is in the index and every entry has its file and marker', () => {
    const marked = collectCoreEntries(readRegisterFiles(ROOT));
    const indexed = parseCoreIndex(read(CORE_INDEX_FILE));
    expect(indexed.map((e) => e.binding)).toEqual(marked.map((e) => e.binding));
    for (const e of indexed) {
      expect(e.module, e.binding).not.toBeNull();
      const rel = `src/features/${e.module!.slice(2)}.ts`;
      expect(existsSync(join(ROOT, rel)), rel).toBe(true);
      expect(parseCoreMarker(read(rel), rel), rel).not.toBeNull();
    }
    expect(indexed.length).toBeGreaterThan(0);
  });

  it('the index declares no feature id twice', () => {
    const ids: string[] = [];
    const loader = new FeatureLoader(null);
    const define = loader.define.bind(loader);
    loader.define = (def: FeatureDefinition) => { ids.push(def.id); define(def); };
    for (const entry of CORE_FEATURES) {
      if (typeof entry === 'function') entry(loader);
      else entry[0](loader, entry[1]);
    }
    expect(ids.length).toBeGreaterThan(CORE_FEATURES.length - 1);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('marker-less register files stay out (des, interfaces, aggregate children; D8)', () => {
    const bindings = parseCoreIndex(read(CORE_INDEX_FILE)).map((e) => e.binding);
    for (const name of ['registerDesFeature', 'registerInterfaceFeatures', 'definePrimitiveFeature', 'defineSignFeature']) {
      expect(bindings).not.toContain(name);
    }
    for (const rel of ['src/features/des.register.ts', 'src/features/interfaces.register.ts', 'src/features/primitive.register.ts', 'src/features/sign.register.ts']) {
      expect(parseCoreMarker(read(rel), rel), rel).toBeNull();
    }
  });
});

describe('host calls the index, no hand list beside it (D6 = C, plan-2703)', () => {
  it('the core host imports CORE_FEATURES once and iterates it, without a define import or call', () => {
    expect(() => assertHostCallsCoreIndex(read(HOST))).not.toThrow();
  });

  it('withCoreFeatures declares exactly the index sequence: same ids, origins and order as CORE_FEATURES', () => {
    const fromIndex = new FeatureLoader(null);
    for (const entry of CORE_FEATURES) {
      if (typeof entry === 'function') entry(fromIndex);
      else entry[0](fromIndex, entry[1]);
    }
    const fromHost = withCoreFeatures(new FeatureLoader(null));
    const view = (l: FeatureLoader) => l.statuses().map((s) => ({ id: s.id, origin: s.origin, activation: s.activation }));
    expect(view(fromHost)).toEqual(view(fromIndex));
    expect(fromHost.statuses().length).toBeGreaterThanOrEqual(CORE_FEATURES.length);
  });

  const loop = '  for (const entry of CORE_FEATURES) {\n    if (typeof entry === \'function\') entry(features); else entry[0](features, entry[1]);\n  }';
  const indexImport = "import { CORE_FEATURES } from '../features/core-features.index';\n";
  const host = (body: string, header = indexImport) =>
    `import type { FeatureLoader } from './rv-feature-loader';\n${header}\nexport function withCoreFeatures(features: FeatureLoader) {\n${body}\n  return features;\n}\n`;

  it('accepts the index loop', () => {
    expect(() => assertHostCallsCoreIndex(host(loop))).not.toThrow();
  });

  it('rejects the hand list (C2 form) even when the index is imported as well', () => {
    const handList = "import { defineAFeature } from '../features/a.register';\n";
    expect(() => assertHostCallsCoreIndex(host('  defineAFeature(features);', handList))).toThrow(/imports \.\.\/features\/a\.register directly/);
    expect(() => assertHostCallsCoreIndex(host(`${loop}\n  defineAFeature(features);`, indexImport + handList))).toThrow(/a\.register directly/);
    expect(() => assertHostCallsCoreIndex(host(`${loop}\n  defineAFeature(features);`))).toThrow(/calls defineAFeature by hand/);
  });

  it('rejects a host without the index import, also when a comment or string names it', () => {
    expect(() => assertHostCallsCoreIndex(host('  // CORE_FEATURES from core-features.index', ''))).toThrow(/exactly one import/);
    expect(() => assertHostCallsCoreIndex(host("  const s = 'core-features.index';", ''))).toThrow(/exactly one import/);
  });

  it('rejects a second index import, an alias or a namespace import', () => {
    expect(() => assertHostCallsCoreIndex(host(loop, indexImport + indexImport))).toThrow(/found 2/);
    expect(() => assertHostCallsCoreIndex(host(loop.replace('of CORE_FEATURES', 'of IDX'), "import { CORE_FEATURES as IDX } from '../features/core-features.index';\n")))
      .toThrow(/must be exactly/);
    expect(() => assertHostCallsCoreIndex(host(loop.replace('of CORE_FEATURES', 'of idx.CORE_FEATURES'), "import * as idx from '../features/core-features.index';\n")))
      .toThrow(/must be exactly/);
  });

  it('rejects an index loop that is missing, doubled or fed a changed sequence', () => {
    expect(() => assertHostCallsCoreIndex(host('  void CORE_FEATURES;'))).toThrow(/0 loop\(s\), 1 use\(s\)/);
    expect(() => assertHostCallsCoreIndex(host(`${loop}\n${loop}`))).toThrow(/2 loop\(s\)/);
    expect(() => assertHostCallsCoreIndex(host(loop.replace('of CORE_FEATURES', 'of CORE_FEATURES.slice(1)')))).toThrow(/0 loop\(s\), 1 use\(s\)/);
    expect(() => assertHostCallsCoreIndex(host(`  (CORE_FEATURES as unknown as unknown[]).reverse();\n${loop}`))).toThrow(/1 loop\(s\), 2 use\(s\)/);
  });
});

describe('marker rules', () => {
  const file = (name: string, marker: string, fn = 'defineXFeature') =>
    ({ rel: `src/features/${name}.register.ts`, text: `// x\n${marker}\nexport function ${fn}(features: FeatureLoader): void {}\n` });

  it('parses order and origin', () => {
    expect(parseCoreMarker('// @feature-index core 7\n')).toEqual({ order: 7, origin: null });
    expect(parseCoreMarker('// @feature-index core 12 origin=core\r\n')).toEqual({ order: 12, origin: 'core' });
    expect(parseCoreMarker('// nothing\n')).toBeNull();
  });

  it.each(['// @feature-index core', '// @feature-index core x', '// @feature-index core 3 origin=community', '// @feature-index private 3', '// @feature-index core 0'])(
    'rejects the malformed marker "%s"', (marker) => {
      expect(() => parseCoreMarker(`${marker}\n`, 'f')).toThrow(FeatureIndexError);
    });

  it('rejects two markers in one file, a repeated order and a file without one define function', () => {
    expect(() => parseCoreMarker('// @feature-index core 1\n// @feature-index core 2\n', 'f')).toThrow(/exactly one/);
    expect(() => collectCoreEntries([file('a', '// @feature-index core 1', 'defineA'), file('b', '// @feature-index core 1', 'defineB')]))
      .toThrow(/order 1 is used twice/);
    expect(() => collectCoreEntries([{ rel: 'src/features/c.register.ts', text: '// @feature-index core 1\nexport const x = 1;\n' }]))
      .toThrow(/exactly one define/);
  });

  it('renders in marker order, not in file order', () => {
    const entries = collectCoreEntries([file('b', '// @feature-index core 2', 'defineB'), file('a', '// @feature-index core 1 origin=core', 'defineA')]);
    const text = renderCoreIndex(entries);
    expect(parseCoreIndex(text)).toEqual([
      { binding: 'defineA', module: './a.register', origin: 'core' },
      { binding: 'defineB', module: './b.register', origin: null },
    ]);
  });
});

describe('acceptance plan-2598 2.0 (F10, 9.3): a new register file with a marker needs no src/core edit', () => {
  it('makes the feature part of the index by marker + regeneration alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'feature-index-'));
    try {
      mkdirSync(join(root, 'src/features'), { recursive: true });
      mkdirSync(join(root, 'src/core'), { recursive: true });
      for (const f of readRegisterFiles(ROOT)) writeFileSync(join(root, f.rel), f.text);
      writeFileSync(join(root, HOST), read(HOST));
      const coreHash = () => createHash('sha256').update(readdirSync(join(root, 'src/core')).sort()
        .map((n) => n + readFileSync(join(root, 'src/core', n), 'utf8')).join('\0')).digest('hex');
      const before = coreHash();
      const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, '--root', root, '--private', 'none', ...args], { encoding: 'utf8' });
      expect(run().status).toBe(0);
      expect(run('--check').status).toBe(0);

      writeFileSync(join(root, 'src/features/foo.register.ts'), [
        '// @feature-index core 99',
        "import type { FeatureLoader } from '../core/rv-feature-loader';",
        'export function defineFooFeature(features: FeatureLoader): void {',
        "  features.define({ id: 'foo', label: 'Foo', activation: ['component:Foo'], origin: 'community', load: () => import('./foo.body') });",
        '}',
        '',
      ].join('\n'));
      const stale = run('--check');
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('misses defineFooFeature (src/features/foo.register.ts carries // @feature-index core 99)');
      expect(stale.stderr).toContain('run: npm run gen:feature-index');

      expect(run().status).toBe(0);
      const entries = parseCoreIndex(readFileSync(join(root, CORE_INDEX_FILE), 'utf8'));
      expect(entries.at(-1)).toEqual({ binding: 'defineFooFeature', module: './foo.register', origin: null });
      expect(coreHash()).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names a hand-edited or orphaned index entry', () => {
    const [core] = renderFeatureIndices(ROOT, null);
    const root = mkdtempSync(join(tmpdir(), 'feature-index-orphan-'));
    try {
      mkdirSync(join(root, 'src/features'), { recursive: true });
      const orphan = core.text.replace('] as const;', '  defineGoneFeature,\n] as const;');
      writeFileSync(join(root, CORE_INDEX_FILE), orphan);
      expect(staleReasons(root, { ...core, root }).join('\n')).toContain('lists defineGoneFeature, but no register file carries its marker');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('private partition rules (synthetic manifest)', () => {
  const manifest = (registrations: Record<string, Record<string, unknown>>) =>
    ({ defaults: 'commercial', rules: [], registrations, path: 'x' }) as unknown as Parameters<typeof partitionPrivateEntries>[0];
  const tiers: Record<string, string> = { a: 'commercial', b: 'internal', c: 'restricted', d: 'commercial', z: 'mystery' };
  const tierOf = (_: unknown, id: string) => tiers[id]!;

  it('splits by tier, keeps manifest order and the special forms', () => {
    const { customer, internal } = partitionPrivateEntries(manifest({
      a: { adapter: './features/a.register', internalBody: './features/a.internal-body' },
      b: { adapter: './features/b.register', sync: true },
      c: { adapter: './features/c.register', after: ['a'] },
      d: { adapter: './features/d.register' },
    }), tierOf);
    expect(customer.map((e) => e.id)).toEqual(['a', 'd']);
    expect(internal.map((e) => [e.id, e.sync])).toEqual([['b', true], ['c', false]]);
    expect(renderPrivateCustomerIndex(customer)).toContain("__RV_INTERNAL__ ? () => import('./features/a.internal-body') : undefined");
    expect(renderPrivateInternalIndex(internal)).toContain("['b', registerB, true],");
  });

  it('rejects an unknown tier, a misplaced special form and a broken after order', () => {
    expect(() => partitionPrivateEntries(manifest({ z: { adapter: './features/z.register' } }), tierOf)).toThrow(/tier mystery belongs to no private index/);
    expect(() => partitionPrivateEntries(manifest({ a: { adapter: './a', sync: true } }), tierOf)).toThrow(/sync registration is an internal-index form/);
    expect(() => partitionPrivateEntries(manifest({ b: { adapter: './b', internalBody: './x' } }), tierOf)).toThrow(/internalBody is a customer-index form/);
    expect(() => partitionPrivateEntries(manifest({ c: { adapter: './c', after: ['a'] }, a: { adapter: './a' } }), tierOf)).toThrow(/c must come after a/);
  });
});
