// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-778 9.13 — trimming library projects for a delivery (F15).
 *
 * The shared fixture (`tests/fixtures/library-trim/`): A uses 2 of the 5
 * documents of B, one of those uses 1 of the 3 documents of C. The trim ships
 * exactly those, bytes unchanged, with their thumbnails and a trimmed
 * `project.json` (same ids, other fields kept), rewrites the hints of the
 * DELIVERED copy to `libraries/<id>/project.json`, leaves the realvirtual library
 * alone and reports — never guesses — an unqualified reference. 9.14 runs the
 * same algorithm in the browser and must arrive at the same digest.
 *
 * Runner: `npm run test:node`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  LibraryTrimError,
  ONLINE_LIBRARY,
  parseLibrarySourceArgs,
  planProjectLibraries,
  trimProjectLibraries,
} from '../scripts/lib/rv-library-trim.mjs';
import { newProject, REALVIRTUAL_HOSTED_LIBRARY_HINT, REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF } from '../src/core/project/rv-project-types';
import {
  collectAssetReferences,
  libraryProjectIdProblem,
  parseGlbJson,
  planLibraryTrim,
  planLibraryTrimSync,
} from '../src/core/project/rv-library-trim-core.mjs';
import {
  EXPECTED_TRIM,
  FIXTURE_FOLDERS,
  FIXTURE_IDS,
  buildLibraryTrimFixture,
  expectedTrimDigest,
  glbWithNodeExtras,
  trimDigest,
  type FixtureFiles,
} from './fixtures/library-trim/library-trim-fixture';

function writeProject(dir: string, files: FixtureFiles): string {
  for (const [rel, bytes] of files) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }
  return dir;
}

function readTree(dir: string): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else out.set(relative(dir, abs).replace(/\\/g, '/'), new Uint8Array(readFileSync(abs)));
    }
  };
  walk(dir);
  return out;
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

describe('library trim (plan-778 9.13)', () => {
  let work: string;
  let projectsDir: string;
  let staged: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-library-trim-'));
    projectsDir = join(work, 'projects');
    const fx = buildLibraryTrimFixture();
    writeProject(join(projectsDir, FIXTURE_FOLDERS.a), fx.a);
    writeProject(join(projectsDir, FIXTURE_FOLDERS.b), fx.b);
    writeProject(join(projectsDir, FIXTURE_FOLDERS.c), fx.c);
    staged = join(work, 'staged', FIXTURE_FOLDERS.a);
    cpSync(join(projectsDir, FIXTURE_FOLDERS.a), staged, { recursive: true });
  });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  it.each(['unused', 'direct', 'nested'])('keeps the canonical online subscription external only for online publishing (%s)', mode => {
    expect(ONLINE_LIBRARY).toEqual({ id: REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF, hint: REALVIRTUAL_HOSTED_LIBRARY_HINT });
    const subscription = { projectId: ONLINE_LIBRARY.id, hint: ONLINE_LIBRARY.hint };
    expect(newProject('My Line').libraries).toContainEqual(expect.objectContaining(subscription));
    const nested = mode === 'nested';
    const doc = { id: 'main', path: 'main.glb' };
    const ref = (sourceId: string) => glbWithNodeExtras([{ AssetReference: { assetId: 'main', providerId: 'library-projects', sourceId } }]);
    const owner = nested ? join(projectsDir, 'parts') : staged;
    if (nested) {
      mkdirSync(owner);
      writeFileSync(join(staged, 'project.json'), JSON.stringify({ id: 'parent', libraries: [{ projectId: 'parts' }], documents: [doc] }));
      writeFileSync(join(staged, doc.path), ref('parts'));
    }
    const file = join(owner, 'project.json');
    const manifest = { id: 'parts', libraries: [subscription], documents: mode === 'unused' ? [] : [doc] };
    writeFileSync(file, JSON.stringify(manifest));
    writeFileSync(join(owner, doc.path), ref(ONLINE_LIBRARY.id));
    expect(() => trimProjectLibraries(staged, { projectsDir })).toThrow(/was not found/);
    const keys = new Set<string>();
    const { plan, shipped } = trimProjectLibraries(staged, { projectsDir }, { onlinePublish: true, trustedCodeKeys: keys });
    expect(plan.realvirtualLibraryUsed).toBe(false);
    expect([...keys]).toEqual([]);
    expect(shipped).toEqual(nested ? ['parts'] : []);
    const copy = nested ? join(staged, 'libraries/parts') : staged;
    expect(readJson(join(copy, 'project.json')).libraries).toEqual([subscription]);
    expect(readFileSync(join(copy, doc.path))).toEqual(Buffer.from(ref(ONLINE_LIBRARY.id)));
    expect(existsSync(join(staged, 'libraries', ONLINE_LIBRARY.id))).toBe(false);
  });

  it('does not waive conflicting hints, other subscriptions or distribution checks', () => {
    const write = (libraries: unknown[]) => writeFileSync(join(staged, 'project.json'), JSON.stringify({ id: 'a', libraries }));
    const online = { projectId: ONLINE_LIBRARY.id, hint: ONLINE_LIBRARY.hint };
    const trim = (libraries = {}) => trimProjectLibraries(staged, { libraries }, { onlinePublish: true });
    write([online, { ...online, hint: 'https://other.invalid/project.json' }]);
    expect(() => trim()).toThrow(/hint/);
    write([online, { projectId: 'unavailable' }]);
    expect(() => trim()).toThrow(/unavailable/);
    write([online]);
    const forbidden = join(work, 'forbidden');
    mkdirSync(forbidden);
    writeFileSync(join(forbidden, 'project.json'), JSON.stringify({ id: ONLINE_LIBRARY.id, kind: 'examples' }));
    expect(() => trim({ [ONLINE_LIBRARY.id]: forbidden })).toThrow(/examples/);
    cpSync(forbidden, join(staged, 'libraries', ONLINE_LIBRARY.id), { recursive: true });
    expect(() => trim()).toThrow(/examples/);
  });

  it('ships exactly the transitively used documents, bytes unchanged, with their thumbnails', async () => {
    const { shipped } = trimProjectLibraries(staged, { projectsDir });
    expect(shipped).toEqual([FIXTURE_IDS.b, FIXTURE_IDS.c]);

    const libs = join(staged, 'libraries');
    expect(readdirSync(libs).sort()).toEqual([FIXTURE_IDS.b, FIXTURE_IDS.c]);
    for (const [id, folder] of [[FIXTURE_IDS.b, FIXTURE_FOLDERS.b], [FIXTURE_IDS.c, FIXTURE_FOLDERS.c]] as const) {
      const manifest = readJson(join(libs, id, 'project.json'));
      expect(manifest.id).toBe(id);
      expect(manifest.documents.map((d: { id: string }) => d.id)).toEqual(EXPECTED_TRIM[id]);
      // D1: allowlist — no author-private field travels
      for (const leaked of ['customKey', 'code', 'provenance', 'settings', 'settingsRef', 'lastPublished', 'activeSceneId', 'folders', 'demos']) {
        expect(manifest, leaked).not.toHaveProperty(leaked);
      }
      expect(Object.keys(manifest).every((k) => ['schemaVersion', 'id', 'name', 'canonicalName', 'kind', 'libraries', 'documents'].includes(k))).toBe(true);
      const source = readJson(join(projectsDir, folder, 'project.json'));
      for (const doc of source.documents as Array<{ id: string; path: string; thumbnail: string }>) {
        const used = (EXPECTED_TRIM[id] as readonly string[]).includes(doc.id);
        expect(existsSync(join(libs, id, doc.path)), `${id}/${doc.path}`).toBe(used);
        expect(existsSync(join(libs, id, doc.thumbnail)), `${id}/${doc.thumbnail}`).toBe(used);
        if (used) {
          expect(Buffer.compare(readFileSync(join(libs, id, doc.path)), readFileSync(join(projectsDir, folder, doc.path)))).toBe(0);
          // the row itself is unchanged too (same id, path, thumbnail, size)
          expect(manifest.documents.find((d: { id: string }) => d.id === doc.id)).toEqual(doc);
        }
      }
    }

    const digest = await trimDigest([FIXTURE_IDS.b, FIXTURE_IDS.c].map((projectId) => ({
      projectId, files: readTree(join(libs, projectId)),
    })));
    expect(digest).toEqual(await expectedTrimDigest());
  });

  it('rewrites hints in the delivered copy only — the sources stay untouched', async () => {
    const before = readTree(join(projectsDir));
    trimProjectLibraries(staged, { projectsDir });

    const a = readJson(join(staged, 'project.json'));
    expect(a.libraries).toEqual([
      { projectId: FIXTURE_IDS.b, label: 'SharedConveyors', hint: `libraries/${FIXTURE_IDS.b}/project.json`, note: 'unknown keys survive' },
      { projectId: 'prj_realvirtual_library', label: 'realvirtual Library' },
    ]);
    const b = readJson(join(staged, 'libraries', FIXTURE_IDS.b, 'project.json'));
    expect(b.libraries).toEqual([{ projectId: FIXTURE_IDS.c, label: 'Fasteners', hint: `libraries/${FIXTURE_IDS.c}/project.json` }]);

    const after = readTree(join(projectsDir));
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [rel, bytes] of before) expect(Buffer.compare(after.get(rel)!, bytes), rel).toBe(0);
  });

  it('never trims the realvirtual library; reports the legacy reference, does not fail on it', async () => {
    const realvirtualDir = join(work, 'app-library');
    mkdirSync(realvirtualDir, { recursive: true });
    writeFileSync(join(realvirtualDir, 'project.json'), JSON.stringify({
      id: 'prj_realvirtual_library',
      documents: [
        { id: 'pallethandling-chainconveyor-1m', path: 'PalletHandling/ChainConveyor-1m.glb' },
        { id: 'pallethandling-europallet', path: 'PalletHandling/Europallet.glb', aliases: ['realvirtual-library-pallethandling-europallet-glb'] },
      ],
    }));
    const lines: string[] = [];
    const { plan } = trimProjectLibraries(staged, { projectsDir, realvirtualLibraryDir: realvirtualDir }, { log: (l) => lines.push(l) });
    expect(plan.realvirtualLibraryUsed).toBe(true);
    expect(existsSync(join(staged, 'libraries', 'prj_realvirtual_library'))).toBe(false);
    expect(plan.legacyRefs).toEqual([expect.objectContaining({
      document: 'plant.glb', assetId: 'realvirtual-library-pallethandling-europallet-glb', resolvesIn: 'prj_realvirtual_library',
    })]);
    expect(lines.some((l) => l.includes("1 unqualified reference(s)"))).toBe(true);
  });

  it('is idempotent: re-trimming a delivered copy (its own libraries/ as the source) gives the same tree', async () => {
    trimProjectLibraries(staged, { projectsDir });
    const first = readTree(staged);
    trimProjectLibraries(staged, {});   // no projects dir: the copy's own libraries/ is the source
    const second = readTree(staged);
    expect([...second.keys()].sort()).toEqual([...first.keys()].sort());
    for (const [rel, bytes] of first) expect(Buffer.compare(second.get(rel)!, bytes), rel).toBe(0);
  });

  it('--library <id>=<folder> wins over --projects-dir', async () => {
    const other = join(work, 'elsewhere', 'B-copy');
    cpSync(join(projectsDir, FIXTURE_FOLDERS.b), other, { recursive: true });
    const parsed = parseLibrarySourceArgs(['--projects-dir', projectsDir, '--library', `${FIXTURE_IDS.b}=${other}`]);
    expect(parsed).toEqual({ projectsDir, libraries: { [FIXTURE_IDS.b]: other } });
    const { plan } = trimProjectLibraries(staged, parsed);
    const b = plan.libraries.find((l) => l.projectId === FIXTURE_IDS.b)!;
    expect((b.source as unknown as { folder: string }).folder).toBe(other);
    expect(() => parseLibrarySourceArgs(['--library', 'no-equals'])).toThrow(/<projectId>=<folder>/);
    expect(() => parseLibrarySourceArgs(['--library', '../x=y'])).toThrow(/path separator|\.\./);
  });

  it('an unresolvable library fails with every cause named (exit-1 error)', async () => {
    rmSync(join(projectsDir, FIXTURE_FOLDERS.c), { recursive: true, force: true });
    expect(() => trimProjectLibraries(staged, { projectsDir })).toThrow(LibraryTrimError);
    let err: LibraryTrimError | null = null;
    try { trimProjectLibraries(staged, { projectsDir }); } catch (e) { err = e as LibraryTrimError; }
    if (!err) throw new Error('expected a LibraryTrimError');
    expect(err.code).toBe('LIBRARY_TRIM_FAILED');
    expect(err.message).toContain(`Library "${FIXTURE_IDS.c}" (needed by ${FIXTURE_IDS.b})`);
    expect(err.message).toContain(`${FIXTURE_IDS.b}:motor-big.glb places "bolt-m8" from library "${FIXTURE_IDS.c}"`);
    expect(existsSync(join(staged, 'libraries'))).toBe(false);   // nothing half-written
  });

  it('a project that uses no library is left byte-identical', async () => {
    const plain = join(work, 'plain');
    writeProject(plain, new Map([
      ['project.json', new TextEncoder().encode('{"id":"prj_plain","name":"plain","documents":[{"id":"m","path":"m.glb"}]}')],
      ['m.glb', new TextEncoder().encode('glTF')],   // not even a valid GLB — tolerated
    ]));
    const before = readTree(plain);
    const { shipped } = trimProjectLibraries(plain, {});
    expect(shipped).toEqual([]);
    const after = readTree(plain);
    expect([...after.keys()]).toEqual([...before.keys()]);
    for (const [rel, bytes] of before) expect(Buffer.compare(after.get(rel)!, bytes)).toBe(0);
  });
});

describe('library trim core (plan-778 9.13)', () => {
  const lib = (id: string, docs: Array<{ id: string; refs?: Array<[string, string]> }>, libraries: string[] = []) => ({
    manifest: {
      id, documents: docs.map((d) => ({ id: d.id, path: `${d.id}.glb` })),
      libraries: libraries.map((projectId) => ({ projectId })),
    },
    docs: new Map(docs.map((d) => [`${d.id}.glb`, glbWithNodeExtras((d.refs ?? []).map(([sourceId, assetId]) => ({
      AssetReference: { assetId, providerId: 'library-projects', sourceId },
    })))])),
  });
  const run = (root: ReturnType<typeof lib>, libs: Array<ReturnType<typeof lib>>, extra: Partial<Parameters<typeof planLibraryTrim>[0]> = {}) => {
    const byId = new Map(libs.map((l) => [l.manifest.id, l]));
    const reader = (l: ReturnType<typeof lib>) => async (path: string) => {
      const bytes = l.docs.get(path);
      return bytes ? { json: parseGlbJson(bytes) } : null;
    };
    return planLibraryTrim({
      manifest: root.manifest,
      readDocument: reader(root),
      openLibrary: async (id) => {
        const l = byId.get(id);
        return l ? { manifest: l.manifest, readDocument: reader(l) } : null;
      },
      ...extra,
    });
  };

  const runBoth = async (root: ReturnType<typeof lib>, libs: Array<ReturnType<typeof lib>>, extra: Partial<Parameters<typeof planLibraryTrim>[0]> = {}) => {
    const reader = (l: ReturnType<typeof lib>) => (path: string) => {
      const bytes = l.docs.get(path);
      return bytes ? { json: parseGlbJson(bytes) } : null;
    };
    const byId = new Map(libs.map(l => [l.manifest.id, l]));
    const sync = planLibraryTrimSync({
      manifest: root.manifest, readDocument: reader(root),
      openLibrary: id => { const l = byId.get(id); return l ? { manifest: l.manifest, readDocument: reader(l) } : null; },
      ...extra,
    });
    const asyncPlan = await run(root, libs, extra);
    const strip = (p: typeof sync) => ({ ...p, libraries: p.libraries.map(({ source: _s, ...rest }) => rest) });
    expect(strip(sync)).toEqual(strip(asyncPlan));
    return sync;
  };

  it('a cycle A → B → A and a self-reference are harmless', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'x']] }], ['B']);
    const b = lib('B', [{ id: 'x', refs: [['A', 'main'], ['B', 'y']] }, { id: 'y' }, { id: 'z' }], ['A', 'B']);
    const plan = await run(a, [b]);
    expect(plan.errors).toEqual([]);
    expect(plan.libraries.map((l) => [l.projectId, l.documentIds])).toEqual([['B', ['x', 'y']]]);
  });

  it('nesting deeper than 16 libraries is refused', async () => {
    const chain = Array.from({ length: 18 }, (_, i) => lib(`L${i}`, [{ id: 'd' }], i < 17 ? [`L${i + 1}`] : []));
    const root = lib('A', [{ id: 'main' }], ['L0']);
    const plan = await run(root, chain);
    expect(plan.errors.map((e) => e.code)).toContain('library-depth');
  });

  it('depth is the SHORTEST chain: a library listed directly AND at the end of a 16-deep chain is not too deep (review D13)', async () => {
    const chain = Array.from({ length: 16 }, (_, i) => lib(`L${i}`, [{ id: 'd' }], i < 15 ? [`L${i + 1}`] : ['X']));
    const x = lib('X', [{ id: 'x' }]);
    const root = lib('A', [{ id: 'main' }], ['L0', 'X']);
    const plan = await run(root, [...chain, x]);
    expect(plan.errors.map((e) => e.code)).not.toContain('library-depth');
  });

  it('a qualified ref to a missing document, or to an unlisted library, is an error naming document and library', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'nope'], ['C', 'c1']] }], ['B']);
    const b = lib('B', [{ id: 'x' }]);
    const c = lib('C', [{ id: 'c1' }]);
    const plan = await run(a, [b, c]);
    expect(plan.errors.map((e) => [e.code, e.document, e.projectId])).toEqual([
      ['document-unresolvable', 'main.glb', 'B'],
      ['library-not-listed', 'main.glb', 'C'],
    ]);
  });

  it('a path-like library id is refused before any source is asked', async () => {
    expect(libraryProjectIdProblem('a/b')).toMatch(/path separator/);
    expect(libraryProjectIdProblem('a\\b')).toMatch(/path separator/);
    expect(libraryProjectIdProblem('..')).toMatch(/\.\./);
    expect(libraryProjectIdProblem('prj_ok-1.2')).toBeNull();
    const a = lib('A', [{ id: 'main' }], ['../evil']);
    let asked = false;
    const plan = await planLibraryTrim({
      manifest: a.manifest, readDocument: async () => null,
      openLibrary: async () => { asked = true; return null; },
    });
    expect(asked).toBe(false);
    expect(plan.errors[0].code).toBe('library-id-invalid');
  });

  it('collects AssetReference from nodes and scenes and the splat qualifier; embedded refs are content', () => {
    const json = {
      nodes: [
        { extras: { realvirtual: { AssetReference: { assetId: 'a', providerId: 'library-projects', sourceId: 'B' } } } },
        { extras: { realvirtual: { AssetReference: { assetId: 'e', embedded: true } } } },
        { extras: { realvirtual: { PlacementMeta: { splatUrl: 's.splat', catalogId: 'sp', providerId: 'library-projects', sourceId: 'B' } } } },
      ],
      scenes: [{ extras: { realvirtual: { AssetReference: { assetId: 'scene-level', path: 'x.glb' } } } }],
    };
    expect(collectAssetReferences(json).map((r) => [r.assetId, r.sourceId, r.splat])).toEqual([
      ['a', 'B', false], ['sp', 'B', true], ['scene-level', null, false],
    ]);
  });

  it('collects nested socket override references from nodes and scenes, including legacy patch maps', () => {
    const qualified = (assetId: string) => ({ assetId, providerId: 'library-projects', sourceId: 'B' });
    const patches = { AssetOverrides: { byAddress: {
      '#socket': { AssetReference: qualified('tool'), AssetOverrides: { byAddress: {
        'nested-placement#socket': { AssetReference: qualified('nested-tool') },
      } } },
      '#embedded': { AssetReference: { ...qualified('embedded'), embedded: true } },
      '#removed': { AssetReference: null },
      '#null': null,
      '#array': [],
      '#scalar': 'ignored',
      '#unrelated': { CustomComponent: { AssetReference: qualified('not-a-placement') } },
    }, byNodeId: { 'old-socket': { AssetReference: qualified('legacy-id') } },
    byPath: { 'Old/Socket': { AssetReference: qualified('legacy-path') } } } };
    for (const holder of ['nodes', 'scenes']) {
      const json = { [holder]: [{ extras: { realvirtual: patches } }] };
      expect(collectAssetReferences(json)).toEqual(
        ['tool', 'legacy-id', 'legacy-path', 'nested-tool'].map(assetId => ({
          ...qualified(assetId), path: null, splat: false,
        })),
      );
    }
  });

  it('selects socket overrides in consumers and transitively in libraries with sync/async parity', async () => {
    const a = lib('A', [{ id: 'main' }], ['B']);
    const b = lib('B', [{ id: 'base' }, { id: 'tool' }, { id: 'sibling' }, { id: 'unused' }], ['C']);
    const c = lib('C', [{ id: 'nested-tool' }, { id: 'unused' }]);
    a.docs.set('main.glb', glbWithNodeExtras([{
      AssetReference: { assetId: 'base', providerId: 'library-projects', sourceId: 'B' },
      AssetOverrides: { byAddress: {
        '#socket': { AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'B' } },
      } },
    }]));
    b.docs.set('tool.glb', glbWithNodeExtras([{ AssetOverrides: { byAddress: {
      '#socket': { AssetReference: { assetId: 'sibling' }, AssetOverrides: { byAddress: {
        'nested-placement#socket': { AssetReference: { assetId: 'nested-tool', providerId: 'library-projects', sourceId: 'C' } },
      } } },
    } } }]));
    const asyncPlan = await run(a, [b, c]);
    expect(asyncPlan.errors).toEqual([]);
    expect(asyncPlan.legacyRefs).toEqual([]);
    expect(asyncPlan.libraries.map(l => [l.projectId, l.documentIds])).toEqual([
      ['B', ['base', 'tool', 'sibling']], ['C', ['nested-tool']],
    ]);
    const reader = (l: ReturnType<typeof lib>) => (path: string) => {
      const bytes = l.docs.get(path);
      return bytes ? { json: parseGlbJson(bytes) } : null;
    };
    const byId = new Map([b, c].map(l => [l.manifest.id, l]));
    const sync = planLibraryTrimSync({
      manifest: a.manifest, readDocument: reader(a),
      openLibrary: id => { const l = byId.get(id); return l ? { manifest: l.manifest, readDocument: reader(l) } : null; },
    });
    const strip = (p: typeof sync) => ({ ...p, libraries: p.libraries.map(({ source: _s, ...rest }) => rest) });
    expect(strip(sync)).toEqual(strip(asyncPlan));
  });

  it('unqualified overrides without an enclosing placement keep the storing project scope', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'tool']] }], ['B']);
    const b = lib('B', [{ id: 'tool' }, { id: 'sibling' }, { id: 'foreign' }]);
    const nodeRefs = [{ AssetReference: { assetId: 'sibling' } }, { AssetReference: { assetId: 'unknown' } }];
    const wrap = (refs: typeof nodeRefs) => [{ AssetOverrides: { byAddress: {
      '#socket': refs[0], '#other-socket': refs[1],
    } } }];
    a.docs.set('main.glb', glbWithNodeExtras([
      { AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'B' } },
      ...nodeRefs,
    ]));
    b.docs.set('tool.glb', glbWithNodeExtras(nodeRefs));
    const nodePlan = await run(a, [b]);
    a.docs.set('main.glb', glbWithNodeExtras([
      { AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'B' } },
      ...wrap(nodeRefs),
    ]));
    b.docs.set('tool.glb', glbWithNodeExtras(wrap(nodeRefs)));
    const overridePlan = await run(a, [b]);
    const decisions = (p: typeof overridePlan) => ({
      errors: p.errors.map(e => [e.code, e.document, e.assetId, e.projectId, e.scopesTried]),
      legacyRefs: p.legacyRefs.map(({ location: _l, ...rest }) => rest),
      libraries: p.libraries.map(l => [l.projectId, l.documentIds]),
    });
    expect(decisions(overridePlan)).toEqual(decisions(nodePlan));
    expect(overridePlan.errors.map(e => [e.document, e.assetId, e.projectId])).toEqual([
      ['main.glb', 'sibling', 'A'], ['main.glb', 'unknown', 'A'], ['B:tool.glb', 'unknown', 'B'],
    ]);
    expect(overridePlan.libraries[0].documentIds).toEqual(['tool', 'sibling']);
    expect(overridePlan.legacyRefs.map(r => [r.document, r.assetId])).toEqual([
      ['main.glb', 'sibling'], ['main.glb', 'unknown'], ['B:tool.glb', 'unknown'],
    ]);
  });

  it('keeps an assetId-only socket override scoped to its external placement', async () => {
    const a = lib('A', [{ id: 'main' }]);
    const libraries = [{ projectId: ONLINE_LIBRARY.id, hint: ONLINE_LIBRARY.hint }];
    const socket = { AssetReference: { assetId: 'tool' } };
    a.docs.set('main.glb', glbWithNodeExtras([{
      AssetReference: { assetId: 'robot', providerId: 'library-projects', sourceId: ONLINE_LIBRARY.id },
      AssetOverrides: { byAddress: { '#socket': socket } },
    }]));
    const options = { manifest: { ...a.manifest, libraries }, externalLibrary: ONLINE_LIBRARY };
    const plan = await runBoth(a, [], options);
    expect(plan.errors).toEqual([]);
    expect(plan.libraries).toEqual([]);
    expect(plan.legacyRefs).toEqual([]);
    expect(plan.realvirtualLibraryUsed).toBe(false);
    // The same id outside that placement still needs a local document.
    a.docs.set('main.glb', glbWithNodeExtras([socket]));
    expect((await runBoth(a, [], options)).errors).toMatchObject([{ code: 'document-unresolvable', projectId: 'A' }]);
  });

  it('an assetId-only socket override on a qualified placement selects its library part', async () => {
    const a = lib('A', [{ id: 'main' }, { id: 'tool' }], ['B']);
    const b = lib('B', [{ id: 'robot' }, { id: 'tool' }, { id: 'unused' }]);
    a.docs.set('main.glb', glbWithNodeExtras([{
      NodeId: 'robot-placement', AssetReference: { assetId: 'robot', providerId: 'library-projects', sourceId: 'B' },
      AssetOverrides: { byAddress: {
        '#21741127-434d-509c-879a-b2e9284d68ae': { AssetReference: { assetId: 'tool' } },
      } },
    }]));
    const before = a.docs.get('main.glb')!.slice();
    const plan = await runBoth(a, [b]);
    expect(plan.errors).toEqual([]);
    expect(plan.legacyRefs).toEqual([]);
    expect(plan.libraries.map(l => [l.projectId, l.documentIds])).toEqual([['B', ['robot', 'tool']]]);
    expect(a.docs.get('main.glb')).toEqual(before);
  });

  it.each(['nested-map', 'compound-address', 'base-document', 'nested-base-document'] as const)('the innermost placement decides unqualified scope (%s)', async form => {
    const qualified = (assetId: string, sourceId: string) => ({ assetId, providerId: 'library-projects', sourceId });
    const a = lib('A', [{ id: 'main' }, { id: 'tool' }], ['B']);
    const b = lib('B', [{ id: 'robot' }, { id: 'tool' }], ['C']);
    const c = lib('C', [{ id: 'carrier' }, { id: 'tool' }, { id: 'unused' }]);
    const tool = { AssetReference: { assetId: 'tool' } };
    const byAddress = form === 'nested-map'
      ? { '#inner': { AssetReference: qualified('carrier', 'C'), AssetOverrides: { byAddress: { '#socket': tool } } } }
      : form === 'compound-address'
        // Child intentionally precedes its ancestor in the stored map.
        ? { 'inner#socket': tool, '#inner': { AssetReference: qualified('carrier', 'C') } }
        : form === 'nested-base-document'
          ? { '#inner': { AssetOverrides: { byAddress: { '#socket': tool } } } }
          : { 'inner#socket': tool };
    if (form === 'base-document' || form === 'nested-base-document') {
      b.docs.set('robot.glb', glbWithNodeExtras([{ NodeId: 'inner', AssetReference: qualified('carrier', 'C') }]));
    }
    a.docs.set('main.glb', glbWithNodeExtras([{ AssetReference: qualified('robot', 'B'), AssetOverrides: { byAddress } }]));
    const plan = await runBoth(a, [b, c]);
    expect(plan.errors).toEqual([]);
    expect(plan.legacyRefs).toEqual([]);
    expect(plan.libraries.map(l => [l.projectId, l.documentIds])).toEqual([
      ['B', ['robot']], ['C', ['carrier', 'tool']],
    ]);
  });

  it('node-level unqualified references still belong to the storing document project', async () => {
    const a = lib('A', [{ id: 'main' }, { id: 'own' }], ['B']);
    const b = lib('B', [{ id: 'own' }]);
    a.docs.set('main.glb', glbWithNodeExtras([{ AssetReference: { assetId: 'own' } }]));
    const plan = await runBoth(a, [b]);
    expect(plan.errors).toEqual([]);
    expect(plan.legacyRefs).toEqual([]);
    expect(plan.libraries[0].documentIds).toEqual([]);
  });

  it('the realvirtual exception wins over a same-id scoped library part (N2)', async () => {
    const a = lib('A', [{ id: 'main' }], ['B']);
    const b = lib('B', [{ id: 'robot' }, { id: 'robots-fanuccrx-10ia-l' }]);
    a.docs.set('main.glb', glbWithNodeExtras([{
      AssetReference: { assetId: 'robot', providerId: 'library-projects', sourceId: 'B' },
      AssetOverrides: { byAddress: { '#socket': { AssetReference: { assetId: 'robots-fanuccrx-10ia-l' } } } },
    }]));
    const plan = await runBoth(a, [b], {
      realvirtualLibrary: { id: 'prj_realvirtual_library', documents: [{ id: 'robots-fanuccrx-10ia-l', path: 'Fanuc.glb' }] },
    });
    expect(plan.errors).toEqual([]);
    expect(plan.libraries[0].documentIds).toEqual(['robot']);
    expect(plan.realvirtualLibraryUsed).toBe(true);
    expect(plan.legacyRefs[0].resolvesIn).toBe('prj_realvirtual_library');
  });

  it('unresolvable unqualified values name the document, node/address, assetId and scopes tried', async () => {
    const a = lib('A', [{ id: 'main' }], ['B']);
    const b = lib('B', [{ id: 'robot' }]);
    a.docs.set('main.glb', glbWithNodeExtras([
      { NodeId: 'robot-placement', AssetReference: { assetId: 'robot', providerId: 'library-projects', sourceId: 'B' },
        AssetOverrides: { byAddress: { '#21741127-434d-509c-879a-b2e9284d68ae': { AssetReference: { assetId: 'missing-tool' } } } } },
      { NodeId: 'own-node', AssetReference: { assetId: 'missing-own' } },
    ]));
    const plan = await runBoth(a, [b], { realvirtualLibrary: { id: 'prj_realvirtual_library', documents: [] } });
    expect(plan.errors).toHaveLength(2);
    const own = plan.errors.find(e => e.assetId === 'missing-own')!;
    const tool = plan.errors.find(e => e.assetId === 'missing-tool')!;
    expect(own).toMatchObject({ code: 'document-unresolvable', document: 'main.glb', projectId: 'A', scopesTried: ['A', 'prj_realvirtual_library'] });
    expect(tool).toMatchObject({ code: 'document-unresolvable', document: 'main.glb', projectId: 'B', scopesTried: ['B', 'prj_realvirtual_library'] });
    for (const word of ['main.glb', 'own-node', 'missing-own', '"A"']) expect(own.message).toContain(word);
    for (const word of ['main.glb', '#21741127-434d-509c-879a-b2e9284d68ae', 'missing-tool', '"B"']) expect(tool.message).toContain(word);
  });

  it('qualified socket overrides keep strict provider/source/id resolution without path or alias fallback', async () => {
    const a = lib('A', [{ id: 'main' }], ['B']);
    const b = lib('B', [{ id: 'tool' }]);
    Object.assign(b.manifest.documents[0], { aliases: ['alias'] });
    a.docs.set('main.glb', glbWithNodeExtras([{ AssetOverrides: { byAddress: {
      '#alias': { AssetReference: { assetId: 'alias', path: 'tool.glb', providerId: 'library-projects', sourceId: 'B' } },
      '#unlisted': { AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'C' } },
      '#other-provider': { AssetReference: { assetId: 'tool', providerId: 'other', sourceId: 'B' } },
    } } }]));
    const plan = await run(a, [b]);
    expect(plan.libraries[0].documentIds).toEqual([]);
    expect(plan.errors.map(e => [e.code, e.document, e.projectId, e.assetId])).toEqual([
      ['document-unresolvable', 'main.glb', 'B', 'alias'],
      ['library-not-listed', 'main.glb', 'C', 'tool'],
    ]);
    expect(plan.legacyRefs).toEqual([expect.objectContaining({ providerId: 'other', sourceId: 'B', assetId: 'tool' })]);
  });

  it('an unqualified ref inside a library is attributed to that library only', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'x']] }], ['B']);
    const b = lib('B', [{ id: 'x' }, { id: 'sibling' }]);
    b.docs.set('x.glb', glbWithNodeExtras([{ AssetReference: { assetId: 'sibling' } }, { AssetReference: { assetId: 'foreign' } }]));
    const plan = await run(a, [b]);
    expect(plan.libraries[0].documentIds).toEqual(['x', 'sibling']);
    expect(plan.legacyRefs.map((r) => [r.document, r.assetId])).toEqual([['B:x.glb', 'foreign']]);
    expect(plan.errors).toEqual([expect.objectContaining({ code: 'document-unresolvable', document: 'B:x.glb', assetId: 'foreign', projectId: 'B' })]);
  });

  it('a legacy project:<path> ref inside a library ships that library\'s document at the path', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'x']] }], ['B']);
    const b = lib('B', [{ id: 'x' }, { id: 'sibling' }]);
    b.docs.set('x.glb', glbWithNodeExtras([{ AssetReference: { assetId: 'project:sibling.glb' } }]));
    const plan = await run(a, [b]);
    expect(plan.errors).toEqual([]);
    expect(plan.libraries[0].documentIds).toEqual(['x', 'sibling']);
  });

  it('the sync and the async driver are one algorithm (same plan)', async () => {
    const a = lib('A', [{ id: 'main', refs: [['B', 'x'], ['B', 'nope']] }], ['B']);
    const b = lib('B', [{ id: 'x', refs: [['C', 'c1']] }, { id: 'y' }], ['C']);
    const c = lib('C', [{ id: 'c1' }, { id: 'c2' }]);
    const byId = new Map([b, c].map((l) => [l.manifest.id, l]));
    const syncReader = (l: ReturnType<typeof lib>) => (path: string) => {
      const bytes = l.docs.get(path);
      return bytes ? { json: parseGlbJson(bytes) } : null;
    };
    const sync = planLibraryTrimSync({
      manifest: a.manifest, readDocument: syncReader(a),
      openLibrary: (id) => { const l = byId.get(id); return l ? { manifest: l.manifest, readDocument: syncReader(l) } : null; },
    });
    const asyncPlan = await run(a, [b, c]);
    const strip = (p: typeof sync) => ({ ...p, libraries: p.libraries.map(({ source: _s, ...rest }) => rest) });
    expect(strip(sync)).toEqual(strip(asyncPlan));
    expect(sync.libraries.map((l) => [l.projectId, l.documentIds])).toEqual([['B', ['x']], ['C', ['c1']]]);
    expect(() => planLibraryTrimSync({ manifest: a.manifest, readDocument: async () => null, openLibrary: () => null }))
      .toThrow(/returned a Promise/);
  });

  it('planProjectLibraries reads only — the Doctor / validator form', async () => {
    const work = mkdtempSync(join(tmpdir(), 'rv-library-plan-'));
    try {
      const fx = buildLibraryTrimFixture();
      const projectsDir = join(work, 'projects');
      writeProject(join(projectsDir, FIXTURE_FOLDERS.a), fx.a);
      writeProject(join(projectsDir, FIXTURE_FOLDERS.b), fx.b);
      writeProject(join(projectsDir, FIXTURE_FOLDERS.c), fx.c);
      const plan = planProjectLibraries(join(projectsDir, FIXTURE_FOLDERS.a), { projectsDir });
      expect(plan.errors).toEqual([]);
      expect(existsSync(join(projectsDir, FIXTURE_FOLDERS.a, 'libraries'))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
