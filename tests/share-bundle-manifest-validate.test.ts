// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1 (2.3, SOL #17, SOL R2 #11; post-impl A8-A10, B12) — the receiver check
 * of a share package. The refusals are TABLE-DRIVEN: each row applies exactly ONE
 * mutation to a well-formed package and names the refusal code it must produce (the
 * well-formed package itself opens). The 5000 bound is checked with a REALLY expanding
 * reference graph (5000 opens, 5001 is refused even with a manipulated manifest count).
 * Plus the multiuser and single-file guards (F20, F26).
 */
import { describe, it, expect } from 'vitest';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import {
  countPlacements, openShareBundle, writeShareBundle, isShareBundle, stampShareBundleMeta, shareBundleSource, ShareBundleError,
  SHARE_BUNDLE_GENERATOR, SHARE_BUNDLE_MAX_PLACEMENTS,
  type RefIdentity, type ShareBundleEdge, type ShareBundleInputDocument,
} from '../src/core/share/rv-share-bundle';
import { prepareShareBytes, SHARE_PLACEMENTS_BLOCKED } from '../src/core/share/rv-share-bytes';
import { group } from './fixtures/bake-fixture';
import { refNode, LICENSE } from './helpers/share-bundle-fixture';

const enc = new TextEncoder();
type Ref = { assetId?: string; providerId?: string; sourceId?: string; path?: string; embedded?: boolean };

/** A document GLB from raw JSON (the check reads JSON only); `refs` become placement nodes. */
function doc(name: string, refs: Ref[] = [], extra: Record<string, unknown> = {}, nodeExtras: Record<string, unknown>[] = []): Uint8Array {
  const nodes = refs.map((r, i) => ({ name: `P${i}`, extras: { realvirtual: { NodeId: `nid-${name}-${i}`, AssetReference: r, PlacementMeta: {} }, ...(nodeExtras[i] ?? {}) } }));
  const text = enc.encode(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ name, nodes: nodes.map((_, i) => i) }], nodes, ...extra }));
  const jsonLength = (text.length + 3) & ~3;
  const out = new Uint8Array(20 + jsonLength);
  out.fill(0x20, 20);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.byteLength, true);
  v.setUint32(12, jsonLength, true); v.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  return out;
}

async function pack(docs: ShareBundleInputDocument[], edges: ShareBundleEdge[], placements: number): Promise<Uint8Array> {
  const w = await writeShareBundle({ root: docs[0].id, shareMeta: { generator: SHARE_BUNDLE_GENERATOR }, documents: docs, resolve: edges, placements });
  const out = new Uint8Array(w.byteLength);
  let at = 0; for (const p of w.parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

const LIB_A = { providerId: 'library-projects', sourceId: 'libA' };
const LIB_B = { providerId: 'library-projects', sourceId: 'libB' };

/** Root places 2 robots and the same part from two libraries (byte-equal: one file, two documents). */
async function sample(): Promise<Uint8Array> {
  const part = doc('Part');
  return pack([
    { id: 'root', bytes: doc('Station', [{ assetId: 'robot' }, { assetId: 'robot' }, { assetId: 'part', ...LIB_A }, { assetId: 'part', ...LIB_B }]), assetId: 'root', name: 'Station', origin: 'project' },
    { id: 'd1', bytes: doc('Robot'), assetId: 'robot', name: 'Robot', origin: 'project' },
    { id: 'd2', bytes: part, assetId: 'part', name: 'Part A', origin: 'library', scope: LIB_A, license: LICENSE },
    { id: 'd3', bytes: part.slice(), assetId: 'part', name: 'Part B', origin: 'library', scope: LIB_B, license: LICENSE },
  ], [
    { from: 'root', ref: { kind: 'doc', assetId: 'robot' }, to: 'd1' },
    { from: 'root', ref: { kind: 'doc', assetId: 'part', ...LIB_A }, to: 'd2' },
    { from: 'root', ref: { kind: 'doc', assetId: 'part', ...LIB_B }, to: 'd3' },
  ], 4);
}

type Json = Record<string, unknown> & { bufferViews: { byteOffset: number; byteLength: number }[]; buffers: { byteLength: number }[] };
type Manifest = Record<string, unknown> & {
  shareMeta: Record<string, unknown>; files: Record<string, unknown>[]; documents: Record<string, unknown>[]; resolve: Record<string, unknown>[];
};

/** Rewrite the container JSON (the BIN chunk stays). */
function edit(bytes: Uint8Array, fn: (m: Manifest, json: Json) => void): Uint8Array {
  const chunks = parseGlbChunks(bytes);
  const json = chunks.json as Json;
  fn((json.asset as { extras: { realvirtual: { shareBundle: Manifest } } }).extras.realvirtual.shareBundle, json);
  return rebuildGlbWithJson(chunks);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof ShareBundleError ? e.detail.code : `not-a-share-error: ${String(e)}`; }
  return 'opened';
}

describe('plan-2810 — share package check', () => {
  it('a well-formed package opens; byte-equal documents of two libraries are one file and two documents', async () => {
    const bytes = await sample();
    expect(isShareBundle(bytes)).toBe(true);
    const opened = await openShareBundle(bytes);
    expect(opened.manifest.files.length).toBe(3);
    expect(opened.manifest.documents.length).toBe(4);
    // Each library document resolves on its own, by its own qualification.
    expect(opened.edge('root', { kind: 'doc', assetId: 'part', ...LIB_A })).toBe('d2');
    expect(opened.edge('root', { kind: 'doc', assetId: 'part', ...LIB_B })).toBe('d3');
    // The exclusive source copies per call and answers only its own edges.
    const src = shareBundleSource(opened, 'tok');
    const a = src.bytes('d2'), b = src.bytes('d2');
    expect(a).not.toBe(b);
    expect(src.lookup({ catalogId: 'robot', glbUrl: '' }, 'root')).toBe('d1');
    expect(src.lookup({ catalogId: 'robot', glbUrl: '' }, 'd1')).toBeNull();
    expect(src.documentOfScope(src.scopeFor('d1'))).toBe('d1');
    expect(src.scopeOfKey(src.keyFor('d3'))).toEqual(src.scopeFor('d3'));
  });

  // One mutation per row; the refusal code it must produce.
  const rows: Array<[string, string, (m: Manifest, json: Json) => void]> = [
    ['unknown version', 'version', m => { m.version = 2; }],
    ['unknown manifest field', 'schema', m => { m.extra = 1; }],
    ['missing share stamp', 'schema', m => { delete (m as Record<string, unknown>).shareMeta; }],
    ['share stamp generator not a string', 'schema', m => { m.shareMeta.generator = 7; }],
    ['share stamp mode not a string', 'schema', m => { m.shareMeta.mode = { x: 1 }; }],
    ['unknown share stamp field', 'schema', m => { m.shareMeta.author = 'x'; }],
    ['document scope with an unknown field', 'schema', m => { (m.documents[2].scope as Record<string, unknown>).extra = 'x'; }],
    ['library document scope without its library', 'schema', m => { delete (m.documents[2].scope as Record<string, unknown>).sourceId; }],
    ['library document without a scope', 'schema', m => { delete m.documents[2].scope; }],
    ['licence id not a string', 'license', m => { (m.documents[2].license as Record<string, unknown>).id = 5; }],
    ['licence with an unknown field', 'schema', m => { (m.documents[2].license as Record<string, unknown>).price = 'x'; }],
    ['attribution field not a string', 'schema', m => { m.documents[2].attribution = { vendor: 1 }; }],
    ['library document without a licence', 'license', m => { delete m.documents[2].license; }],
    ['negative file length', 'bounds', (m, json) => { m.files[0].byteLength = -4; json.bufferViews[0].byteLength = -4; }],
    ['file length beyond its view', 'bounds', m => { (m.files[0].byteLength as number) += 4; }],
    ['two files on one bufferView', 'bounds', m => { m.files[1].bufferView = m.files[0].bufferView; }],
    ['overlapping bufferViews', 'bounds', (_m, json) => { json.bufferViews[1].byteOffset = json.bufferViews[0].byteOffset; }],
    ['an extra bufferView outside the file table', 'bounds', (_m, json) => { json.bufferViews.push({ ...json.bufferViews[0] }); }],
    ['declared buffer length differs from the BIN chunk', 'bounds', (_m, json) => { json.buffers[0].byteLength += 4; }],
    ['a file no document uses', 'schema', m => { m.documents[1].file = m.documents[2].file; }],
    ['duplicate document id', 'schema', m => { m.documents[3].id = 'd2'; }],
    ['an isolated document', 'edges', m => { m.documents.push({ ...m.documents[1], id: 'd9' }); }],
    ['a missing edge', 'edges', m => { m.resolve.pop(); }],
    ['an extra edge no document needs', 'edges', m => { m.resolve.push({ from: 'd1', ref: { kind: 'doc', assetId: 'robot' }, to: 'd1' }); }],
    ['a duplicate edge', 'edges', m => { m.resolve.push({ ...m.resolve[0] }); }],
    ['a contradicting edge', 'edges', m => { m.resolve.push({ ...m.resolve[1], to: 'd3' }); }],
    ['an edge to a missing document', 'edges', m => { m.resolve[0].to = 'nope'; }],
    ['two library targets swapped (same id, other library)', 'edges', m => { const t = m.resolve[1].to; m.resolve[1].to = m.resolve[2].to; m.resolve[2].to = t; }],
    ['an edge to a document of another identity', 'edges', m => { m.resolve[0].to = 'd2'; }],
    ['a manipulated placement count', 'placements', m => { m.placements = 5; }],
    ['a manifest count above 5000', 'placements', m => { m.placements = SHARE_BUNDLE_MAX_PLACEMENTS + 1; }],
  ];
  it.each(rows)('refuses %s', async (_name, code, mutation) => {
    expect(await codeOf(openShareBundle(edit(await sample(), mutation)))).toBe(code);
  });

  it('refuses a hash that does not recompute', async () => {
    const bad = (await sample()).slice(); bad[bad.byteLength - 9] ^= 0xff;
    expect(await codeOf(openShareBundle(bad))).toBe('hash');
  });

  // Documents a package can never carry: one row per document defect (the edges are otherwise right).
  const docRows: Array<[string, string, Uint8Array]> = [
    ['an embedded reference', 'embedded', doc('Station', [{ assetId: 'robot', embedded: true }])],
    ['a runtime placement marker', 'runtime-marker', doc('Station', [{ assetId: 'robot' }], {}, [{ _rvDeferredPlacement: { occurrence: 'x' } }])],
    ['an external image uri', 'external-uri', doc('Station', [], { images: [{ uri: 'https://example.invalid/tex.png' }] })],
    ['an external buffer uri', 'external-uri', doc('Station', [], { buffers: [{ uri: 'model.bin', byteLength: 4 }] })],
  ];
  it.each(docRows)('refuses a document with %s', async (_name, code, root) => {
    const bytes = await pack([{ id: 'root', bytes: root, assetId: 'root', name: 'S', origin: 'project' }], [], 0);
    expect(await codeOf(openShareBundle(bytes))).toBe(code);
  });

  it('a path reference is not answered by a url edge, nor a url by a path edge', async () => {
    const root = doc('Station', [{ assetId: '', path: 'parts/box.glb' }]);
    const box = doc('Box');
    const as = (ref: RefIdentity) => pack([
      { id: 'root', bytes: root, assetId: 'root', name: 'S', origin: 'project' },
      { id: 'd1', bytes: box, assetId: 'parts/box.glb', name: 'Box', origin: 'project' },
    ], [{ from: 'root', ref, to: 'd1' }], 1);
    expect(await codeOf(openShareBundle(await as({ kind: 'path', path: 'parts/box.glb' })))).toBe('opened');
    expect(await codeOf(openShareBundle(await as({ kind: 'url', url: 'https://example.invalid/parts/box.glb' })))).toBe('edges');
    expect(await codeOf(openShareBundle(await as({ kind: 'path', path: 'parts/other.glb' })))).toBe('edges');
  });

  it('refuses cycles and nesting deeper than the runtime', async () => {
    const cycle = await pack([
      { id: 'root', bytes: doc('S', [{ assetId: 'a' }]), assetId: 'root', name: 'S', origin: 'project' },
      { id: 'd1', bytes: doc('A', [{ assetId: 'b' }]), assetId: 'a', name: 'A', origin: 'project' },
      { id: 'd2', bytes: doc('B', [{ assetId: 'a' }]), assetId: 'b', name: 'B', origin: 'project' },
    ], [
      { from: 'root', ref: { kind: 'doc', assetId: 'a' }, to: 'd1' },
      { from: 'd1', ref: { kind: 'doc', assetId: 'b' }, to: 'd2' },
      { from: 'd2', ref: { kind: 'doc', assetId: 'a' }, to: 'd1' },
    ], 3);
    expect(await codeOf(openShareBundle(cycle))).toBe('cycle');
    // A chain of 17 nested placements (the runtime nests 16).
    const n = 17;
    const docs: ShareBundleInputDocument[] = [{ id: 'root', bytes: doc('S', [{ assetId: 'c1' }]), assetId: 'root', name: 'S', origin: 'project' }];
    const edges: ShareBundleEdge[] = [{ from: 'root', ref: { kind: 'doc', assetId: 'c1' }, to: 'd1' }];
    for (let i = 1; i <= n; i++) {
      docs.push({ id: `d${i}`, bytes: doc(`C${i}`, i < n ? [{ assetId: `c${i + 1}` }] : []), assetId: `c${i}`, name: `C${i}`, origin: 'project' });
      if (i < n) edges.push({ from: `d${i}`, ref: { kind: 'doc', assetId: `c${i + 1}` }, to: `d${i + 1}` });
    }
    expect(await codeOf(openShareBundle(await pack(docs, edges, n)))).toBe('depth');
    // 16 levels open.
    const ok = docs.slice(0, 17).map((d, i) => (i === 16 ? { ...d, bytes: doc('C16') } : d));
    expect(await codeOf(openShareBundle(await pack(ok, edges.slice(0, 16), 16)))).toBe('opened');
  });

  it('the 5000 bound counts the REAL expansion: 5000 open, 5001 is refused even with a manipulated count', async () => {
    // 50 rows × (1 + 99 leaves) = 5000 occurrences from two small documents.
    const row = doc('Row', Array.from({ length: 99 }, () => ({ assetId: 'leaf' })));
    const leaf = doc('Leaf');
    const make = (extraLeaf: boolean) => pack([
      { id: 'root', bytes: doc('S', [...Array.from({ length: 50 }, () => ({ assetId: 'row' })), ...(extraLeaf ? [{ assetId: 'leaf' }] : [])]), assetId: 'root', name: 'S', origin: 'project' },
      { id: 'd1', bytes: row, assetId: 'row', name: 'Row', origin: 'project' },
      { id: 'd2', bytes: leaf, assetId: 'leaf', name: 'Leaf', origin: 'project' },
    ], [
      { from: 'root', ref: { kind: 'doc', assetId: 'row' }, to: 'd1' },
      ...(extraLeaf ? [{ from: 'root', ref: { kind: 'doc', assetId: 'leaf' }, to: 'd2' } as ShareBundleEdge] : []),
      { from: 'd1', ref: { kind: 'doc', assetId: 'leaf' }, to: 'd2' },
    ], extraLeaf ? 4999 : 5000);
    const opened = await openShareBundle(await make(false));
    expect(opened.manifest.placements).toBe(5000);
    expect(await codeOf(openShareBundle(await make(true)))).toBe('placements');
  });

  it('socket values count per occurrence (not per node name) and replace the default socket content (A10)', async () => {
    // Two placements of the same robot, both NAMED "R" (names never match), each with its own tool in the socket
    // `#nid-flange`, whose default content (doc `default_tool`) they replace; a third emptied socket places nothing.
    const robot = doc('Robot', [{ assetId: 'default_tool' }]);
    const robotJson = parseGlbChunks(robot).json as { nodes: { extras: { realvirtual: Record<string, unknown> } }[] };
    robotJson.nodes[0].extras.realvirtual.NodeId = 'nid-flange';
    const robotBytes = rebuildGlbWithJson({ ...parseGlbChunks(robot), json: robotJson });
    const socket = (assetId?: string) => ({ AssetOverrides: { byAddress: { '#nid-flange': { AssetReference: assetId ? { assetId } : {} } } } });
    const root = doc('S', [{ assetId: 'robot' }, { assetId: 'robot' }, { assetId: 'robot' }], {}, []);
    const rootJson = parseGlbChunks(root).json as { nodes: { name: string; extras: { realvirtual: Record<string, unknown> } }[] };
    rootJson.nodes.forEach(n => { n.name = 'R'; });
    Object.assign(rootJson.nodes[0].extras.realvirtual, socket('tool_a'));
    Object.assign(rootJson.nodes[1].extras.realvirtual, socket('tool_b'));
    Object.assign(rootJson.nodes[2].extras.realvirtual, socket());
    const rootBytes = rebuildGlbWithJson({ ...parseGlbChunks(root), json: rootJson });
    const docs = new Map<string, Uint8Array>([['root', rootBytes], ['robot', robotBytes], ['ta', doc('A')], ['tb', doc('B')], ['def', doc('Default')]]);
    const edges: Record<string, Record<string, string>> = { root: { robot: 'robot' }, robot: { default_tool: 'def', tool_a: 'ta', tool_b: 'tb' } };
    const resolve = (from: string, ref: RefIdentity) => (ref.kind === 'doc' ? edges[from]?.[ref.assetId] ?? null : null);
    // 3 robots + tool_a + tool_b; the default tool replaced (twice) and emptied (once) never counts.
    expect(countPlacements('root', docs, resolve)).toBe(5);
  });

  it('stamps name and receiver mode into the manifest only', async () => {
    const bytes = await sample();
    const before = await openShareBundle(bytes);
    const rootBefore = before.documentBytes.get('root')!.slice(); // an independent copy
    const stamped = new Uint8Array(stampShareBundleMeta(bytes, { name: 'Gameboy', mode: 'commissioning' }, 'realvirtual WEB test'));
    const after = await openShareBundle(stamped);
    expect(after.manifest.shareMeta).toMatchObject({ name: 'Gameboy', mode: 'commissioning', generator: 'realvirtual WEB test' });
    expect(after.documentBytes.get('root')).toEqual(rootBefore);
  });
});

describe('plan-2810 — who may build a package (F20, F26)', () => {
  const source = (bytes: ArrayBuffer) => ({
    document: () => ({ key: 'k', name: 'Station', dirty: false, busy: false, hasPlacements: true, getSavedBytes: async () => bytes, save: async () => ({ status: 'saved' } as never) }),
    loadedFile: () => null,
  });

  it('Multiuser (no allowPackage) stays blocked by placements; the share dialog gets the package marker', async () => {
    const root = group('Station');
    root.add(refNode('P0', 'nid-p0', { assetId: 'robot' }, [0, 0, 0]));
    const bytes = await objectToGlb(root);
    expect(await prepareShareBytes(source(bytes), 1e9)).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
    expect(await prepareShareBytes(source(bytes), 1e9, false, { allowPackage: true })).toMatchObject({ status: 'ready', package: true });
  });

  it('a package container is never shared again as a file, not even with allowPackage', async () => {
    const container = (await sample()).slice().buffer as ArrayBuffer;
    const deps = { document: () => null, loadedFile: () => ({ name: 'x', bytes: container }) };
    expect(await prepareShareBytes(deps, 1e9, false, { allowPackage: true })).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
  });
});
