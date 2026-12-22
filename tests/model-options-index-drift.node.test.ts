// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FeatureIndexError, MODEL_OPTIONS_INDEX_FILE, collectModelOptionEntries,
  parseModelOptionsIndex, renderCoreIndex, renderModelOptionsIndex,
} from '../scripts/lib/feature-index.mjs';
import { readModelOptionFiles, renderFeatureIndices, staleReasons } from '../scripts/gen-feature-index.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(ROOT, 'scripts/gen-feature-index.mjs');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const file = (folder: string) => ({ rel: `src/plugins/models/${folder}/model-options.ts` });

describe('model-options index is current (run: npm run gen:feature-index)', () => {
  it('--check exits 0 and reports model options', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8' });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain('model options ');
  });

  it('the file on disk equals the render output (LF-normalized), also without a private root', () => {
    const entries = collectModelOptionEntries(readModelOptionFiles(ROOT));
    expect(read(MODEL_OPTIONS_INDEX_FILE)).toBe(renderModelOptionsIndex(entries));
    const out = renderFeatureIndices(ROOT, null).find((o) => o.rel === MODEL_OPTIONS_INDEX_FILE);
    expect(out).toMatchObject({ root: ROOT, label: 'model options', text: renderModelOptionsIndex(entries) });
  });

  it('every model-options file is indexed and every indexed module has its file', () => {
    const dir = join(ROOT, 'src/plugins/models');
    const folders = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'model-options.ts')))
      .map((e) => e.name).sort();
    const indexed = parseModelOptionsIndex(read(MODEL_OPTIONS_INDEX_FILE));
    expect(indexed).toEqual(folders.map((folder) => `./${folder}/model-options`));
    for (const module of indexed) {
      expect(existsSync(join(dir, `${module.slice(2)}.ts`)), module).toBe(true);
    }
    expect(indexed.length).toBeGreaterThan(0);
  });

  it('boot imports the generated modules and has no model-options glob call', () => {
    const source = read('src/boot/boot-start-model.ts');
    expect(source).toMatch(/import \{ MODEL_OPTION_MODULES \} from '\.\.\/plugins\/models\/model-options\.index';/);
    expect(source).not.toMatch(/import\.meta\.glob(?:<[^>]*>)?\s*\(\s*['"][^'"]*model-options/);
    expect(source).toContain('registerModelOptionModules(MODEL_OPTION_MODULES)');
    expect(source).toContain('for (const mod of MODEL_OPTION_MODULES)');
  });
});

describe('model-options index grammar', () => {
  it('collects only direct model-options files, sorted by plain folder code units', () => {
    const entries = collectModelOptionEntries([
      file('z'), file('a-b'), file('Z'), file('9 demo'), file('$demo'),
      { rel: 'src/plugins/models/nested/child/model-options.ts' },
      { rel: 'src/plugins/models/other/index.ts' },
    ]);
    expect(entries).toEqual(['$demo', '9 demo', 'Z', 'a-b', 'z'].map((folder) => ({
      ...file(folder), folder, module: `./${folder}/model-options`,
      binding: `options_${folder.replace(/[^A-Za-z0-9_$]/g, '_')}`,
    })));
    expect(parseModelOptionsIndex(renderModelOptionsIndex(entries))).toEqual(entries.map((e) => e.module));
  });

  it('rejects binding collisions', () => {
    expect(() => collectModelOptionEntries([file('a-b'), file('a_b')])).toThrow(FeatureIndexError);
    expect(() => collectModelOptionEntries([file('a-b'), file('a_b')])).toThrow(/binding options_a_b/);
  });

  it('renders an empty array, namespace value imports, and a type-only contract import', () => {
    const empty = renderModelOptionsIndex([]);
    expect(empty).toContain('export const MODEL_OPTION_MODULES: readonly ModelOptionsModule[] = [];');
    expect(parseModelOptionsIndex(empty)).toEqual([]);
    const text = renderModelOptionsIndex(collectModelOptionEntries([file('Demo')]));
    expect(text).toContain("import * as options_Demo from './Demo/model-options';");
    expect(text).toContain("import type { ModelOptionsModule } from './model-option-plugin';");
    expect(text).not.toContain('\r');
    expect(parseModelOptionsIndex(text.replace(/\n/g, '\r\n'))).toEqual(['./Demo/model-options']);
  });

  const valid = () => renderModelOptionsIndex(collectModelOptionEntries([file('A'), file('B')]));
  it('parses modules in array order', () => {
    const swapped = valid().replace('  options_A,\n  options_B,', '  options_B,\n  options_A,');
    expect(parseModelOptionsIndex(swapped)).toEqual(['./B/model-options', './A/model-options']);
  });

  it.each([
    (text: string) => text.replace('  options_A,', '  missing,'),
    (text: string) => text.replace('  options_A,', '  options_B,'),
    (text: string) => text.replace('  options_A,\n', ''),
    (text: string) => text.replace('import type', 'import'),
    (text: string) => text + '\nsideEffect();\n',
    (text: string) => text.replace('  options_A,', '  ...options_A,'),
  ])('rejects hand-edited or unparseable content (%#)', (edit) => {
    expect(() => parseModelOptionsIndex(edit(valid()))).toThrow(FeatureIndexError);
  });
});

describe('model-options drift diagnostics', () => {
  it('an added folder misses its entry, a removed file leaves a listed entry, and regeneration fixes both', () => {
    const root = mkdtempSync(join(tmpdir(), 'model-options-index-'));
    try {
      mkdirSync(join(root, 'src/features'), { recursive: true });
      writeFileSync(join(root, 'src/features/core-features.index.ts'), renderCoreIndex([]));
      const add = (folder: string) => {
        const path = join(root, file(folder).rel);
        mkdirSync(join(root, 'src/plugins/models', folder), { recursive: true });
        writeFileSync(path, `export const baseModel = '${folder}';\n`);
      };
      const run = (...args: string[]) => spawnSync(process.execPath,
        [SCRIPT, '--root', root, '--private', 'none', ...args], { encoding: 'utf8' });
      add('A');
      expect(run().status).toBe(0);
      expect(run('--check').status).toBe(0);
      add('B');
      const added = run('--check');
      expect(added.status).toBe(1);
      expect(added.stderr).toContain('misses ./B/model-options');
      expect(added.stderr).toContain('run: npm run gen:feature-index');
      expect(run().status).toBe(0);
      expect(run('--check').status).toBe(0);
      rmSync(join(root, file('A').rel));
      const removed = run('--check');
      expect(removed.status).toBe(1);
      expect(removed.stderr).toContain('lists ./A/model-options');
      expect(removed.stderr).toContain('src/plugins/models/A/model-options.ts');
      expect(run().status).toBe(0);
      expect(run('--check').status).toBe(0);
      const out = renderFeatureIndices(root, null).find((o) => o.rel === MODEL_OPTIONS_INDEX_FILE)!;
      writeFileSync(join(root, MODEL_OPTIONS_INDEX_FILE), out.text.replace(' * GENERATED', ' * Edited: GENERATED'));
      expect(staleReasons(root, out).join('\n')).toMatch(/edited by hand|differs/);
    } finally {
      // Only remove the absolute directory allocated by mkdtempSync above.
      rmSync(root, { recursive: true, force: true });
    }
  });
});
