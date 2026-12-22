// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2641 Phase 1: measurements and log transport, without any real build. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { SourceMapConsumer, SourceMapGenerator } from 'source-map-js';
import * as helper from './helpers/static-import-graph';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';
import { EAGER_METRIC_FIXTURE, FULL_FIXTURE_PATHS, PIN_FIXTURE_PATHS } from './helpers/eager-metric-fixture';
// @ts-expect-error — plain Node .mjs implementation, no declarations in this phase's scope.
import * as eager from '../scripts/lib/eager-core-report.mjs';
// @ts-expect-error — plain Node .mjs implementation, no declarations in this phase's scope.
import { computeCoreChangeRate } from '../scripts/core-change-rate.mjs';

type Edge = { from: string; to: string };
type SourceModule = { id: string; bytes: number; gzip: number; imports: string[]; notInPin: { spec: string; kind: string }[] };
type Check = { id: string; ok: boolean; message: string };
type SourceModel = { entryId: string; modules: SourceModule[]; checks: Check[]; protectedEdges?: Edge[] };
type BundleModule = { id: string; bytes: number; gzipAlone: number; gzipShare: number };
type Records = Record<string, Record<string, unknown>[]>;

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'rv-eager-'));
  directories.push(root);
  for (const [file, text] of Object.entries(files)) {
    const path = resolve(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  }
  return root;
}

function sourceFixture() {
  const root = fixture({
    'src/main.ts': [
      'import { left } from "./left";',
      'import { right } from "./right";',
      'import type { OnlyType } from "./only-type";',
      'import { type OtherType } from "./other-type";',
      'import data from "./data.json?query";',
      'import "./theme.css";',
      'import icon from "./icon.svg?url";',
      'import "some-package";',
      'const lazy = () => import("./lazy");',
      'const modules = import.meta.glob("./behaviors/*.ts");',
      'const more = import.meta.glob(["./extra/**/*.ts"]);',
      'const fake = "import.meta.glob(\'not-a-glob\')";',
      'console.log(left, right, data, modules, more, icon, lazy, fake); // removed ü',
    ].join('\r\n'),
    'src/left.ts': 'import { shared } from "./shared";\nexport const left = shared;\n',
    'src/right.ts': 'import { shared } from "./shared";\nexport const right = shared;\n',
    'src/shared.ts': 'import { tail } from "./tail";\n/* removed */ export const shared = "Grüße 😀" + tail;\n',
    'src/tail.ts': 'export const tail = "尾";\n',
    'src/only-type.ts': 'export interface OnlyType {}',
    'src/other-type.ts': 'export interface OtherType {}',
    'src/lazy.ts': 'export const lazy = 1;',
    'src/data.json': '{"bytes":"not in the source pin"}',
    'src/theme.css': 'body { color: red; }',
    'src/behaviors/a.ts': 'export const behavior = true;',
  });
  const model = eager.buildSourceModel(resolve(root, 'src/main.ts'), helper, { webRoot: root }, { metric: PIN_METRIC }) as SourceModel;
  return { root, model };
}

function transport(parts: Records): string {
  let log = '';
  for (const [part, records] of Object.entries(parts)) eager.emitRecords(part, records, (line: string) => { log += line; });
  return log;
}

function measurementError(fn: () => unknown) {
  expect(fn).toThrowError(eager.MeasureError);
  try { fn(); } catch (error) { expect(error).toMatchObject({ code: 2 }); }
}

function recordsFor(model: SourceModel): Records {
  return {
    meta: [{ entryId: model.entryId, hasPrivate: true, webCommit: 'fixture', privateCommit: 'fixture',
      date: '2026-12-04T00:00:00.000Z', node: 'fixture', pins: {
        'eager-source-graph': { budgetBytes: 10000, measuredBytes: 1000 },
        'entry-chunk': { budgetBytes: 200, measuredBytes: 100 },
        'demo-entry-chunk': { budgetBytes: 250, measuredBytes: 120 },
      } }],
    'source-module': model.modules,
    'source-check': model.checks,
    edge: (model.protectedEdges ?? []).map(edge => {
      const saving = eager.exclusiveForEdges(model, model.entryId, [edge]);
      return { ...edge, bytes: saving.bytes, gzip: saving.gzip, removedCount: saving.removedIds.length };
    }),
    'bundle-main': [{ fileBytes: 100, mappedBytes: 98, unmappedBytes: 2, gzip: 60 }],
    'bundle-main-module': [{ id: 'src/main.ts', bytes: 98, gzipAlone: 59, gzipShare: 59 },
      { id: '(unmapped)', bytes: 2, gzipShare: 1 }],
    'bundle-main-allchunks': [{ id: 'src/main.ts', bytes: 98 }, { id: '(unmapped)', bytes: 2 }],
    'bundle-demo': [{ fileBytes: 120, mappedBytes: 118, unmappedBytes: 2, gzip: 70 }],
    'bundle-demo-module': [{ id: 'src/main.ts', bytes: 118, gzipAlone: 69, gzipShare: 69 },
      { id: '(unmapped)', bytes: 2, gzipShare: 1 }],
    'bundle-demo-allchunks': [{ id: 'src/main.ts', bytes: 118 }, { id: 'src/shared.ts', bytes: 30 }, { id: '(unmapped)', bytes: 2 }],
    'bundle-demo-boot': [{ id: 'src/main.ts', bytes: 118 }, { id: 'src/shared.ts', bytes: 30 }, { id: '(unmapped)', bytes: 2 }],
    'bundle-check': [{ id: 'fixture-utf8', ok: true, message: 'Fixture byte sums agree' }],
  };
}

describe('eager core source model (9.1)', () => {
  it('uses the pin walker and codeBytes, with type and dynamic imports outside the graph', () => {
    const { root, model } = sourceFixture();
    const graph = helper.eagerGraph(resolve(root, 'src/main.ts'), { metric: PIN_METRIC });
    expect(model.modules.map(row => row.id)).toEqual([
      'src/left.ts', 'src/main.ts', 'src/right.ts', 'src/shared.ts', 'src/tail.ts',
    ]);
    expect(model.modules.reduce((total, row) => total + row.bytes, 0))
      .toBe([...graph].reduce((total, file) => total + helper.codeBytes(file), 0));
    expect(model.checks.every(row => row.ok)).toBe(true);
    expect([...eager.reachable(model, model.entryId)].sort()).toEqual(model.modules.map(row => row.id));
    const main = model.modules.find(row => row.id === 'src/main.ts')!;
    expect(main.imports).toEqual(['src/left.ts', 'src/right.ts']);
    expect(main.notInPin).toEqual(expect.arrayContaining([
      { spec: './data.json?query', kind: 'json' }, { spec: './theme.css', kind: 'asset' },
      { spec: './icon.svg?url', kind: 'asset' }, { spec: 'some-package', kind: 'package' },
      { spec: './behaviors/*.ts', kind: 'glob' }, { spec: './extra/**/*.ts', kind: 'glob' },
    ]));
    expect(main.notInPin.some(row => row.spec === 'not-a-glob')).toBe(false);
    const shared = model.modules.find(row => row.id === 'src/shared.ts')!;
    expect(shared.gzip).toBe(gzipSync(helper.codeText(resolve(root, shared.id)), { level: 9 }).length);
  });

  it('flags divergent counting, an incomplete walker and duplicate module identities', () => {
    const { root } = sourceFixture();
    const entry = resolve(root, 'src/main.ts');
    const wrongBytes = eager.buildSourceModel(entry, { ...helper, codeBytes: () => 0 }, { webRoot: root }, { metric: PIN_METRIC });
    expect(wrongBytes.checks.find((row: Check) => row.id === 'source-bytes').ok).toBe(false);
    const incomplete = eager.buildSourceModel(entry, { ...helper, eagerGraph: () => new Set([entry]) }, { webRoot: root }, { metric: PIN_METRIC });
    expect(incomplete.checks.find((row: Check) => row.id === 'source-reachability').ok).toBe(false);
    const repeated = eager.buildSourceModel(entry, { ...helper, eagerGraph: () => [entry, entry] }, { webRoot: root }, { metric: PIN_METRIC });
    expect(repeated.checks.find((row: Check) => row.id === 'source-unique').ok).toBe(false);
  });

  it.each(['pin', 'full'] as const)('shares walker reachability and excluded lazy boundaries for %s (plan-2656 9.2)', metric => {
    const root = fixture(EAGER_METRIC_FIXTURE);
    const walker = helper.createEagerWalker({ root });
    const entry = resolve(root, 'src/main.ts');
    const model = eager.buildSourceModel(entry, walker, { webRoot: root }, { metric }) as SourceModel;
    const expected = metric === 'pin' ? PIN_FIXTURE_PATHS : FULL_FIXTURE_PATHS;
    const graphIds = [...walker.eagerGraph(entry, { metric })]
      .map(file => eager.moduleId(file, { webRoot: root })).sort();
    expect(model.modules.map(row => row.id)).toEqual(expected);
    expect([...eager.reachable(model)].sort()).toEqual(graphIds);
    expect(model.modules.reduce((sum, row) => sum + row.bytes, 0))
      .toBe([...walker.eagerGraph(entry, { metric })].reduce((sum, file) => sum + walker.codeBytes(file), 0));
    expect(model.checks.every(row => row.ok)).toBe(true);
    const main = model.modules.find(row => row.id === 'src/main.ts')!;
    expect(main.notInPin).toEqual(expect.arrayContaining([
      { kind: 'glob', spec: './lazy/*.ts' }, { kind: 'glob', spec: './disabled/*.ts' },
      { kind: 'glob', spec: 'pattern' }, { kind: 'dynamic', spec: './dynamic' },
      { kind: 'package', spec: 'some-package' },
    ]));
    const behavior = model.modules.find(row => row.id === 'src/core/behaviors.ts')!;
    if (metric === 'full') {
      expect(main.notInPin).not.toContainEqual({ kind: 'mjs', spec: './engine.mjs' });
      expect(main.notInPin).not.toContainEqual({ kind: 'glob', spec: './plain/*.tsx' });
      expect(behavior.notInPin).toEqual([]);
      expect(behavior.imports).toEqual(['src/behaviors/Conveyor.ts']);
    } else {
      expect(main.notInPin).toContainEqual({ kind: 'mjs', spec: './engine.mjs' });
      expect(main.notInPin).toContainEqual({ kind: 'glob', spec: './plain/*.tsx' });
      expect(behavior.notInPin).toContainEqual({ kind: 'glob', spec: '../behaviors/*.ts' });
    }
  });

  it('keeps codeText/codeBytes equal for LF, CRLF, TSX, comments and real source files', () => {
    const root = fixture({
      'fixture.ts': '// removed\r\nconst text = "Grüße 😀"; /* removed */\r\n',
      'fixture.tsx': 'const view = <div>// JSX /* kept */{/* gone */}{"尾"}</div>;\r\n',
    });
    expect(helper.codeText(resolve(root, 'fixture.ts'))).toBe('\nconst text = "Grüße 😀"; \n');
    for (const file of [resolve(root, 'fixture.ts'), resolve(root, 'fixture.tsx'),
      resolve(helper.REPO_ROOT, 'src/main.ts'), resolve(helper.REPO_ROOT, 'src/core/hmi/App.tsx')]) {
      expect(Buffer.byteLength(helper.codeText(file), 'utf8')).toBe(helper.codeBytes(file));
      expect(helper.codeText(file)).not.toContain('\r\n');
    }
  });

  it('normalizes web, private, staged, npm, virtual and outside module ids', () => {
    const root = fixture({});
    const roots = { webRoot: join(root, 'web'), privateRoot: join(root, 'pro') };
    expect(eager.moduleId(join(roots.webRoot, 'src/core/a.ts'), roots)).toBe('src/core/a.ts');
    expect(eager.moduleId(join(roots.privateRoot, 'src/a.ts'), roots)).toBe('private/src/a.ts');
    expect(eager.moduleId('/stage/realvirtual-web/src/a.ts', {})).toBe('src/a.ts');
    expect(eager.moduleId('/stage/realvirtual-web-pro/src/a.ts', {})).toBe('private/src/a.ts');
    expect(eager.moduleId('/stage/realvirtual-web/node_modules/@scope/pkg/a.js', {})).toBe('npm:@scope/pkg');
    expect(eager.moduleId('/node_modules/react/index.js', {})).toBe('npm:react');
    expect(eager.moduleId('\0virtual:module', roots)).toBe('other:\0virtual:module');
    expect(eager.moduleId(null, roots)).toBe('(unmapped)');
    expect(eager.moduleId('/outside/a.ts', roots)).toBe('other:outside/a.ts');
  });
});

describe('exclusive source and group savings (9.2)', () => {
  it('counts shared modules only when both protected edges are removed', () => {
    const { model } = sourceFixture();
    const edges = eager.protectedEdges(model, ['src/left.ts', 'src/right.ts']) as Edge[];
    model.protectedEdges = edges;
    expect(edges).toHaveLength(2);
    for (const edge of edges) expect(eager.exclusiveForEdges(model, model.entryId, [edge]).bytes).toBe(0);
    const saving = eager.exclusiveForEdges(model, model.entryId, edges);
    expect(saving.removedIds).toEqual(['src/shared.ts', 'src/tail.ts']);
    expect(saving.bytes).toBe(model.modules.filter(row => saving.removedIds.includes(row.id))
      .reduce((total, row) => total + row.bytes, 0));
    const groups = [{ id: 'both', edges: [{ from: 'src/*.ts', to: 'src/**/shared.ts' }] }];
    const result = eager.groupSavings(model, model.entryId, groups, new Map([
      ['src/shared.ts', { mainBytes: 19, demoBytes: 23 }], ['src/tail.ts', { mainBytes: 7, demoBytes: 11 }],
    ]));
    expect(result[0]).toMatchObject({ id: 'both', edges, ...saving, mainBytes: 26, demoBytes: 34 });
    expect(eager.groupSavings(model, model.entryId, [{ id: 'none', edges: [{ from: 'src/no.ts', to: '**' }] }])[0])
      .toMatchObject({ edges: [], removedIds: [], bytes: 0, gzip: 0 });
    expect(eager.matchesGlob('src/a/b.ts', 'src/*.ts')).toBe(false);
  });
});

describe('UTF-8 bundle attribution (9.3, 9.3b)', () => {
  it('measures multibyte spans, multiline columns, sourceRoot and gzip in real bytes', () => {
    const root = fixture({ 'dist/assets/entry.js': '/*x*/const a="ü😀";\nconst b="尾";' });
    const path = join(root, 'dist/assets/entry.js');
    const code = readFileSync(path, 'utf8');
    const map = new SourceMapGenerator({ file: 'entry.js', sourceRoot: '../../src' });
    map.addMapping({ generated: { line: 1, column: 5 }, source: 'a.ts', original: { line: 1, column: 0 } });
    map.addMapping({ generated: { line: 2, column: 0 }, source: 'b.ts', original: { line: 1, column: 0 } });
    const result = eager.attributeUtf8(code, JSON.parse(map.toString()), SourceMapConsumer, dirname(path),
      { webRoot: root, diskBytes: statSync(path).size, maxUnmapped: 1 });
    const first = code.indexOf('\n') + 1;
    expect(result.modules).toEqual([
      { id: 'src/a.ts', bytes: Buffer.byteLength(code.slice(5, first)),
        gzipAlone: gzipSync(code.slice(5, first), { level: 9 }).length,
        gzipShare: Math.round(result.gzip * Buffer.byteLength(code.slice(5, first)) / result.fileBytes) },
      { id: 'src/b.ts', bytes: Buffer.byteLength(code.slice(first)),
        gzipAlone: gzipSync(code.slice(first), { level: 9 }).length,
        gzipShare: Math.round(result.gzip * Buffer.byteLength(code.slice(first)) / result.fileBytes) },
    ]);
    expect(result.unmappedBytes).toBe(5);
    expect(result.modules.reduce((total: number, row: BundleModule) => total + row.bytes, result.unmappedBytes)).toBe(statSync(path).size);
    expect(result.checks.every((row: Check) => row.ok)).toBe(true);
    const rejected = eager.attributeUtf8(code, JSON.parse(map.toString()), SourceMapConsumer, dirname(path), { webRoot: root });
    expect(rejected.checks.find((row: Check) => row.id === 'bundle-unmapped').ok).toBe(false);
    measurementError(() => eager.assertChecks(rejected.checks));
    const wrongDisk = eager.attributeUtf8(code, JSON.parse(map.toString()), SourceMapConsumer, dirname(path),
      { webRoot: root, diskBytes: 1, maxUnmapped: 1 });
    expect(wrongDisk.checks.find((row: Check) => row.id === 'bundle-utf8').ok).toBe(false);
  });

  it('preserves leading, null-source and trailing unmapped spans', () => {
    const root = fixture({});
    const map = new SourceMapGenerator();
    map.addMapping({ generated: { line: 1, column: 1 }, source: 'a.ts', original: { line: 1, column: 0 } });
    map.addMapping({ generated: { line: 1, column: 3 } });
    map.addMapping({ generated: { line: 1, column: 4 }, source: 'a.ts', original: { line: 1, column: 1 } });
    map.addMapping({ generated: { line: 1, column: 5 } });
    const result = eager.attributeUtf8('xüaxb尾', JSON.parse(map.toString()), SourceMapConsumer, root, { webRoot: root, maxUnmapped: 1 });
    expect(result.textById['a.ts']).toBe('üab');
    expect(result.unmappedBytes + result.mappedBytes).toBe(Buffer.byteLength('xüaxb尾'));
    expect(result.unmappedBytes).toBe(Buffer.byteLength('xx尾'));
    const noMap = eager.attributeUtf8('尾', null, SourceMapConsumer, root);
    expect(noMap).toMatchObject({ modules: [], mappedBytes: 0, unmappedBytes: 3 });
  });

  it('applies the unmapped threshold only to the entry chunk', () => {
    const root = fixture({ 'dist/assets/entry.js': 'abcd', 'dist/assets/lazy.js': 'abcd' });
    for (const name of ['entry', 'lazy']) {
      const map = new SourceMapGenerator({ file: `${name}.js` });
      map.addMapping({ generated: { line: 1, column: name === 'lazy' ? 2 : 0 },
        source: `../../src/${name}.ts`, original: { line: 1, column: 0 } });
      writeFileSync(join(root, `dist/assets/${name}.js.map`), map.toString());
    }
    const result = eager.attributeBuild(join(root, 'dist'), 'assets/entry.js', SourceMapConsumer, { webRoot: root });
    expect(result.checks.every((row: Check) => row.ok)).toBe(true);
    expect(result.checks.filter((row: Check & { chunk: string }) => row.chunk === 'lazy.js').map((row: Check) => row.id))
      .toEqual(['bundle-utf8']);
    const rejected = eager.attributeBuild(join(root, 'dist'), 'assets/lazy.js', SourceMapConsumer, { webRoot: root });
    expect(rejected.entry.unmappedBytes).toBe(2);
    expect(rejected.entry.fileBytes).toBe(4);
    expect(rejected.checks.find((row: Check) => row.id === 'bundle-unmapped').ok).toBe(false);
  });

  it('keeps a module present only in a boot chunk out of the dead class (9.3b)', () => {
    const root = fixture({ 'dist/assets/entry.js': 'const entry=1;', 'dist/assets/boot.js': 'const boot="ü";',
      'dist/assets/missing-map.js': 'const lazy=2;' });
    for (const name of ['entry', 'boot']) {
      const map = new SourceMapGenerator({ file: `${name}.js` });
      map.addMapping({ generated: { line: 1, column: 0 }, source: `../../src/${name}.ts`, original: { line: 1, column: 0 } });
      writeFileSync(join(root, `dist/assets/${name}.js.map`), map.toString());
    }
    const result = eager.attributeBuild(join(root, 'dist'), 'assets/entry.js', SourceMapConsumer,
      { webRoot: root }, ['entry.js', 'boot.js']);
    expect(result.allChunks).toEqual(expect.arrayContaining([
      { id: 'src/boot.ts', bytes: Buffer.byteLength('const boot="ü";') },
      { id: '(unmapped)', bytes: Buffer.byteLength('const lazy=2;') },
    ]));
    expect(result.checks.every((row: Check) => row.ok)).toBe(true);
    const parts: Records = {
      meta: [{ entryId: 'src/entry.ts' }],
      'source-module': ['entry', 'boot'].map(name => ({ id: `src/${name}.ts`, bytes: 20, gzip: 30, imports: [], notInPin: [] })),
      'bundle-demo': [{ fileBytes: result.entry.fileBytes, gzip: result.entry.gzip, mappedBytes: result.entry.mappedBytes, unmappedBytes: 0 }],
      'bundle-demo-module': result.entry.modules,
      'bundle-demo-allchunks': result.allChunks,
      'bundle-demo-boot': result.boot,
    };
    const classes = { rules: [{ pattern: 'src/boot.ts', class: 'dead-or-duplicate', reason: 'Must be rejected' }] };
    const report = eager.buildReport(parts, { classes });
    expect(report.modules.find((row: { id: string }) => row.id === 'src/boot.ts')).toMatchObject({
      notInEntry: true, inAnyChunk: true, demoBytes: 0, bootDemo: Buffer.byteLength('const boot="ü";'), conflict: true,
    });
    expect(report.classification.conflicts).toEqual(['src/boot.ts']);
    const duplicates = { rules: [{ ...classes.rules[0], knownDuplicate: true }] };
    expect(eager.buildReport(parts, { classes: duplicates }).classification.conflicts).toEqual([]);
  });
});

describe('transport, reports and classification (9.5)', () => {
  it('round-trips through interleaved CRLF logs with byte-identical JSON and CSV reports', () => {
    const { model } = sourceFixture();
    model.protectedEdges = eager.protectedEdges(model, ['src/left.ts', 'src/right.ts']);
    const parts = recordsFor(model);
    const groups = [{ id: 'shared', edges: [{ from: 'src/*.ts', to: '**' }] }];
    const direct = eager.buildReport(parts, { groups });
    const noise = transport(parts).split('\n').filter(Boolean)
      .map(line => `2026-12-04T12:00:00Z ${line}\r\nnoise from build\r\n`).join('');
    const parsed = eager.parseLog(`noise mentions @@rv-eager {not JSON}\n${noise}`);
    const restored = eager.buildReport(parsed, { groups });
    expect(parsed).toEqual(parts);
    expect(restored).toEqual(direct);
    expect(JSON.stringify(restored)).toBe(JSON.stringify(direct));
    expect(eager.reportFiles(restored, { groups: true })).toEqual(eager.reportFiles(direct, { groups: true }));
    expect(eager.reportFiles(restored)['eager-edges.csv']).toContain('single-edge values are not additive');
    expect(restored.totals.main.pin).toMatchObject({ budgetBytes: 200, measuredBytes: 100, deltaFromPin: 0 });
    expect(restored.areas.find((row: { id: string }) => row.id === 'src/shared.ts').demoBytes).toBe(0);
    const out = fixture({});
    eager.writeReport(restored, out, { groups: true });
    for (const [name, content] of Object.entries(eager.reportFiles(direct, { groups: true }))) {
      expect(readFileSync(join(out, name), 'utf8')).toBe(content);
    }
    expect(eager.parseLog(`${transport(parts)}\n${transport(parts)}`)).toEqual(parts);
    expect(eager.mergeParts(parts, { edge: parts.edge })).toEqual(parts);
  });

  it('rejects truncation, counts, hashes, malformed records and conflicting duplicates with code 2', () => {
    const parts: Records = { meta: [{ hasPrivate: true }] };
    const log = transport(parts);
    measurementError(() => eager.parseLog(log.replace(/^@@rv-eager-end.*\n/m, '')));
    measurementError(() => eager.parseLog(log.replaceAll('"count":1', '"count":2')));
    measurementError(() => eager.parseLog(log.replace('"hasPrivate":true', '"hasPrivate":false')));
    measurementError(() => eager.parseLog('@@rv-eager-begin {broken}\n'));
    measurementError(() => eager.parseLog('@@rv-eager-end {"part":"meta","count":0}\n'));
    measurementError(() => eager.parseLog(`${log}${transport({ meta: [{ hasPrivate: false }] })}`));
    measurementError(() => eager.mergeParts(parts, { meta: [{ hasPrivate: false }] }));
    measurementError(() => eager.parseLog('only build output'));
    expect(eager.parseLog(transport({ edge: [] }))).toEqual({ edge: [] });
  });

  it('loads ordered class maps with first-match semantics and reports class byte totals', () => {
    const root = fixture({
      'first.json': JSON.stringify({ catalog: ['2.0'], rules: [
        { pattern: 'src/main.ts', class: 'stays', reason: 'Entry' },
        { pattern: 'src/shared.ts', class: 'existing-seam', seam: '2.0', reason: 'Shared seam' },
      ] }),
      'second.json': JSON.stringify({ rules: [{ pattern: 'src/**', class: 'new-seam', seam: '2.14', reason: 'Remainder' }] }),
    });
    const classes = eager.loadClassMaps([join(root, 'first.json'), join(root, 'second.json')]);
    expect(classes.classify('src/main.ts')).toMatchObject({ class: 'stays', ruleIndex: 0 });
    expect(classes.classify('src/shared.ts')).toMatchObject({ class: 'existing-seam', seam: '2.0', ruleIndex: 1 });
    expect(classes.classify('npm:react')).toBeNull();
    const { model } = sourceFixture();
    const report = eager.buildReport(recordsFor(model), { classes });
    expect(report.classification.summary.find((row: { id: string }) => row.id === 'stays')).toMatchObject({
      sourceBytes: model.modules.find(row => row.id === 'src/main.ts')!.bytes, mainBytes: 98, demoBytes: 118,
    });
    expect(report.classification.unclassified).toEqual(['(unmapped)']);
  });
});

describe('core change rate (9.5 / F9)', () => {
  it('deduplicates plans, counts binary/renamed core paths and partitions ISO weeks', () => {
    const log = [
      'aaaa\t2026-12-04\tfeat plan-2641 and PLAN-2641?', '1\t0\tsrc/core/a.ts',
      'bbbb\t2026-12-03\tplan-2641, plan-2598', '2\t1\tdocs/a.md',
      'cccc\t2026-11-27\tfix no plan', '-\t-\tsrc/boot/image.bin',
      'dddd\t2026-11-26\tPLAN-2585?', '1\t1\tsrc/{other => core}/moved.ts',
      'eeee\t2026-11-26\tplan-9999', '1\t0\tsrc/core-extra/a.ts',
    ].join('\r\n');
    expect(computeCoreChangeRate(log, { corePaths: ['src/core', 'src/boot'] })).toEqual({
      commitsTotal: 5, commitsTouchingCore: 3, plansTotal: 4, plansTouchingCore: 2, commitShare: 3 / 5, planShare: 1 / 2,
      weeks: [
        { week: '2026-W48', commitsTotal: 3, commitsTouchingCore: 2, plansTotal: 2, plansTouchingCore: 1, commitShare: 2 / 3, planShare: 1 / 2 },
        { week: '2026-W49', commitsTotal: 2, commitsTouchingCore: 1, plansTotal: 2, plansTouchingCore: 1, commitShare: 1 / 2, planShare: 1 / 2 },
      ],
    });
    expect(computeCoreChangeRate('', {}).commitShare).toBe(0);
    expect(computeCoreChangeRate('abcd\t2021-01-01\tplan-1\n1\t0\tsrc/core/a.ts').weeks[0].week).toBe('2020-W53');
  });
});
