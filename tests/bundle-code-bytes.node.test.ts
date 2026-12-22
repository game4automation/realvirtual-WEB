// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2531 Phase 1: comment-free startup measurements and fixed reserve boundaries. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import BUDGETS from './bundle-budgets.json';
import { codeBytes, createEagerWalker, DISK_FILE_SYSTEM, eagerGraph, isOverBudget, lfBytes, REPO_ROOT, reservedBudget } from './helpers/static-import-graph';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';
import { EAGER_METRIC_FIXTURE, FULL_FIXTURE_PATHS, PIN_FIXTURE_PATHS } from './helpers/eager-metric-fixture';

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(text: string, extension = 'ts'): string {
  const directory = mkdtempSync(resolve(REPO_ROOT, 'tests/.bundle-code-bytes-'));
  temporaryDirectories.push(directory);
  const file = resolve(directory, `fixture.${extension}`);
  writeFileSync(file, text, 'utf8');
  return file;
}

describe('bundle: code bytes without comments (plan-2531)', () => {
  it('drops a 200 KB block comment, SPDX header, line comments and comments before EOF', () => {
    const code = '\nconst value = 1; \n\n';
    const commented = '// SPDX-License-Identifier: AGPL-3.0-only\n'
      + `const value = 1; /*${'x'.repeat(200_000)}*/\n// line comment\n/* before EOF */`;
    expect(codeBytes(fixture(commented))).toBe(codeBytes(fixture(code)));
    expect(codeBytes(fixture(commented))).toBe(Buffer.byteLength(code, 'utf8'));
  });

  it.each(['ts', 'tsx', 'mjs'])('keeps strings, template text, regexes and UTF-8 bytes in .%s', (extension) => {
    const code = [
      'const url = "http://x";',
      'const literal = "/* not a comment */ // ü 😀";',
      'const template = `// template /* text */ ${"http://x"} /* tail */`;',
      'const regex = /https?:\\/\\/[^/]+\\/\\*/g;',
      'const computed = `head ${1 + 2} // tail /* kept */`;',
    ].join('\n');
    const commented = code.replace('1 + 2', '1 /* expression */+ 2');
    expect(codeBytes(fixture(code, extension))).toBe(Buffer.byteLength(code, 'utf8'));
    expect(codeBytes(fixture(commented, extension))).toBe(Buffer.byteLength(code, 'utf8'));
  });

  it('drops whole JSDoc comments, including parsed @link identifiers and type expressions', () => {
    const code = '\nfunction value() { return 1; }\n';
    const commented = '/** See {@link value}.\n * @returns {number} the value\n */' + code;
    expect(codeBytes(fixture(commented))).toBe(Buffer.byteLength(code, 'utf8'));
  });

  it('keeps JSX text and attributes while dropping comments inside empty and nested JSX expressions', () => {
    const code = 'const view = <div title="http://x /* kept */">// JSX /* text */\n'
      + '{}{1 + 2}<span>/* more text */ // kept</span>\n</div>;\n';
    const commented = code.replace('{}', '{/* empty expression */}')
      .replace('1 + 2', '1 /* nested expression */+ 2') + '// EOF comment';
    expect(codeBytes(fixture(code, 'tsx'))).toBe(Buffer.byteLength(code, 'utf8'));
    expect(codeBytes(fixture(commented, 'tsx'))).toBe(Buffer.byteLength(code, 'utf8'));
  });

  it('counts CRLF as LF, including UTF-8 text and comments', () => {
    const code = 'const text = "Grüße 😀";\n\nconst next = 2;\n';
    const commented = code.replace('\n\n', '\n// removed\n');
    expect(codeBytes(fixture(commented.replace(/\n/g, '\r\n')))).toBe(Buffer.byteLength(code, 'utf8'));
    expect(codeBytes(fixture(commented))).toBe(codeBytes(fixture(commented.replace(/\n/g, '\r\n'))));
  });

  it('keeps +100 KB green and +151 KB red, with equality at the budget already red', () => {
    const pin = { measuredBytes: 1_000_000, reserveBytes: 150_000, budgetBytes: 1_150_000 };
    expect(reservedBudget(pin.measuredBytes, pin.reserveBytes)).toBe(pin.budgetBytes);
    expect(isOverBudget(pin.measuredBytes + 100_000, pin)).toBe(false);
    expect(isOverBudget(pin.measuredBytes + 149_999, pin)).toBe(false);
    expect(isOverBudget(pin.measuredBytes + 150_000, pin)).toBe(true);
    expect(isOverBudget(pin.measuredBytes + 150_001, pin)).toBe(true);
    expect(isOverBudget(pin.measuredBytes + 151_000, pin)).toBe(true);
  });

  it('the real eager graph contains comments and its code fits inside the reserved budget', () => {
    const files = [...eagerGraph(resolve(REPO_ROOT, 'src/main.ts'), { metric: PIN_METRIC })];
    expect(files.length).toBeGreaterThan(100);
    const source = files.reduce((sum, file) => sum + lfBytes(file), 0);
    const code = files.reduce((sum, file) => sum + codeBytes(file), 0);
    expect(code).toBeLessThan(source);
    expect(code).toBeLessThan(BUDGETS.pins['eager-source-graph'].budgetBytes);
  }, 30_000); // Compiler parsing of the full graph can exceed Vitest's default 5 s on a busy host.
});

describe('bundle: full eager metric (plan-2656 9.1)', () => {
  it('adds mjs, both eager glob callee forms and their transitive imports while preserving pin', () => {
    const directory = dirname(fixture('placeholder'));
    for (const [file, text] of Object.entries(EAGER_METRIC_FIXTURE)) {
      const path = resolve(directory, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
    }
    const walker = createEagerWalker({ root: directory });
    const entry = resolve(directory, 'src/main.ts');
    const paths = (metric: 'pin' | 'full') => [...walker.eagerGraph(entry, { metric })]
      .map(file => relative(directory, file).replace(/\\/g, '/')).sort();
    expect(paths('pin')).toEqual(PIN_FIXTURE_PATHS);
    expect(paths('full')).toEqual(FULL_FIXTURE_PATHS);
    expect(walker.eagerGraph(entry)).toEqual(walker.eagerGraph(entry, { metric: 'pin' }));
    const expectedPinBytes = PIN_FIXTURE_PATHS.reduce((sum, file) =>
      sum + Buffer.byteLength(EAGER_METRIC_FIXTURE[file]), 0);
    const pinBytes = [...walker.eagerGraph(entry, { metric: 'pin' })]
      .reduce((sum, file) => sum + walker.codeBytes(file), 0);
    expect(pinBytes).toBe(expectedPinBytes);
    expect(walker.codeText(resolve(directory, 'src/engine.mjs')))
      .toBe('import "./engine-tail.mjs";\nexport const engine = "Grüße 😀";\n');
    expect(paths('pin')).toEqual(PIN_FIXTURE_PATHS);
  });

  it('enumerates glob matches through the supplied inventory and never inventories pin', () => {
    const directory = dirname(fixture('placeholder'));
    const main = resolve(directory, 'main.ts');
    const selected = resolve(directory, 'virtual/selected.ts');
    const hidden = resolve(directory, 'virtual/hidden.ts');
    const blobs = new Map([
      [main, 'const modules = import.meta.glob("./virtual/*.ts", { eager: true });\n'],
      [selected, 'export const selected = 1;\n'],
      [hidden, 'export const hidden = 1;\n'],
    ]);
    const listings: string[] = [];
    const fs = {
      ...DISK_FILE_SYSTEM,
      existsSync: (path: string) => blobs.has(path),
      readFileSync: ((path: string, encoding?: string) => {
        const text = blobs.get(path);
        if (text == null) throw new Error('Unexpected read');
        return encoding ? text : Buffer.from(text);
      }) as typeof DISK_FILE_SYSTEM.readFileSync,
      inventory: (path: string) => { listings.push(path); return [{ name: 'selected.ts', directory: false }]; },
    };
    const walker = createEagerWalker({ root: directory, fs });
    expect([...walker.eagerGraph(main, { metric: 'pin' })]).toEqual([main]);
    expect(listings).toEqual([]);
    expect([...walker.eagerGraph(main, { metric: 'full' })].sort()).toEqual([main, selected].sort());
    expect(listings).toEqual([resolve(directory, 'virtual')]);
    expect(walker.eagerGraph(main, { metric: 'full' }).has(hidden)).toBe(false);
  });
});
