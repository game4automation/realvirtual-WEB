// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2812 — contract test of the seam "exclusive reference source per open"
 * (contract-plugins Rule 10; node-identity 4/8; documents-projects 4; bake-picking 1/2).
 *
 * A load that brings `referenceSource` resolves EVERY reference from it — main
 * document placements, an authored nested placement, a socket override, a
 * qualified library reference, a path and a url reference, a placement switched
 * on later, the reload — while `fetch`, every library source and the project
 * source THROW and count. A `null` from `lookup` is missing (never a fallback),
 * the binding ends with the open (a waiting job is abandoned, not re-resolved; a
 * later job of the expired open is refused before any resolver is asked), and a
 * signature-worker failure re-reads the bytes from the source.
 *
 * The source here is a plain stub (a map of documents and edges): the seam knows
 * nothing about who builds it (no share / package logic, plan-2810 does that).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D, type Group } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { markDeferredPlacement, setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../src/core/library/library-types';
import type { ExclusiveReferenceSource, PlacementRef } from '../src/core/engine/rv-placement-instancer';
import { defineExclusiveReferenceSource } from '../src/core/engine/rv-reference-source-define';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { LoadAbortedError } from '../src/core/engine/rv-scene-loader';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { waitForPlacements as settle } from './helpers/wait-for-placements';
import { group, withComponent } from './fixtures/bake-fixture';

// A signature-worker failure, on demand: the verifier then takes the refetch it was handed.
const worker = vi.hoisted(() => ({ failNext: 0, refetched: 0 }));
vi.mock('../src/core/persistence/rv-sig-verify', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/persistence/rv-sig-verify')>();
  return {
    ...real,
    verifyRvSigBuffer: async (buffer: ArrayBuffer, refetch?: () => Promise<ArrayBuffer>, options?: object) => {
      if (worker.failNext > 0 && refetch) {
        worker.failNext--;
        worker.refetched++;
        // The transferable round-trip detached `buffer`; the geometry comes from the refetch.
        return real.verifyRvSigBuffer(await refetch(), undefined, options);
      }
      return real.verifyRvSigBuffer(buffer, refetch, options);
    },
  };
});

// plan-2810 A1: the ordinary resolver, counted. While `resolver.locked` every call throws and counts.
const resolver = vi.hoisted(() => ({ locked: false, calls: [] as string[] }));
vi.mock('../src/core/library/library-origin', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/library/library-origin')>();
  const guard = (what: string): void => {
    if (!resolver.locked) return;
    resolver.calls.push(what);
    throw new Error(`ordinary resolver asked under an expired source: ${what}`);
  };
  return {
    ...real,
    resolveDocumentRef: (...a: Parameters<typeof real.resolveDocumentRef>) => { guard(`ref:${a[0].catalogId}`); return real.resolveDocumentRef(...a); },
    resolveDocumentRefSettled: (...a: Parameters<typeof real.resolveDocumentRefSettled>) => { guard(`settled:${a[0].catalogId}`); return real.resolveDocumentRefSettled(...a); },
  };
});

// ─── Documents ──────────────────────────────────────────────────────────

const ROBOT = 'doc_robot';
const TOOL = 'doc_tool';
const CELL = 'doc_cell';
const BOX = 'doc_box';
const LIB_PART = 'lib_part';
const BOX_PATH = 'parts/box.glb';
const BOX_URL = 'https://example.invalid/parts/url-box.glb';

function box(name: string): Mesh {
  const m = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial({ color: 0x777777 }));
  m.name = name;
  return m;
}

function refNode(name: string, id: string, ref: { assetId: string; providerId?: string; sourceId?: string; path?: string; enabled?: boolean },
  pos: [number, number, number], overrides?: Record<string, unknown>): Object3D {
  const node = new Object3D();
  node.name = name;
  node.position.set(...pos);
  setNodeId(node, id);
  setAssetReference(node, ref);
  setPlacementMeta(node, {});
  if (overrides) node.userData.realvirtual.AssetOverrides = { byAddress: overrides };
  return node;
}

/** A robot-like part with a declared socket. */
function robotTree(): Group {
  const root = group('Robot');
  root.add(box('RobotBody'));
  const flange = withComponent(group('Flange'), 'AssetSocket', { Accepts: ['robotflange'] });
  setNodeId(flange, 'nid-flange');
  root.add(flange);
  const sig = withComponent(group('Greifer'), 'PLCOutputBool', { Name: 'Greifer', Status: { Value: false } });
  setNodeId(sig, 'nid-greifer');
  root.add(sig);
  return root;
}

function leaf(name: string): Group {
  const root = group(name);
  root.add(box(`${name}Body`));
  return root;
}

/** A cell that itself places BOX (an authored nested placement, unqualified: resolves in the cell's document). */
function cellTree(): Group {
  const root = group('Cell');
  root.add(box('CellBody'));
  root.add(refNode('InnerBox', 'nid-inner-box', { assetId: BOX }, [0.5, 0, 0]));
  return root;
}

/** Main document: 2 robots (R1 with a tool in its socket), R3 switched off, a cell, a library part, a path and a url reference. */
function stationTree(): Group {
  const root = group('Station');
  root.add(refNode('R1', 'nid-r1', { assetId: ROBOT }, [2, 0, 0], { '#nid-flange': { AssetReference: { assetId: TOOL } } }));
  root.add(refNode('R2', 'nid-r2', { assetId: ROBOT }, [4, 0, 0]));
  root.add(refNode('R3', 'nid-r3', { assetId: ROBOT, enabled: false }, [6, 0, 0]));
  root.add(refNode('Cell', 'nid-cell', { assetId: CELL }, [0, 0, 4]));
  root.add(refNode('LibPart', 'nid-libpart', { assetId: LIB_PART, providerId: 'library-projects', sourceId: 'libA' }, [2, 0, 4]));
  root.add(refNode('PathBox', 'nid-pathbox', { assetId: '', path: BOX_PATH }, [4, 0, 4]));
  root.add(refNode('UrlBox', 'nid-urlbox', { assetId: '', path: BOX_URL }, [6, 0, 4]));
  return root;
}

// ─── The stub source ────────────────────────────────────────────────────

interface Edge { from: string; ref: { assetId?: string; providerId?: string; sourceId?: string; path?: string }; to: string }

const EDGES: Edge[] = [
  { from: 'station', ref: { assetId: ROBOT }, to: 'robot' },
  { from: 'station', ref: { assetId: CELL }, to: 'cell' },
  { from: 'station', ref: { assetId: LIB_PART, providerId: 'library-projects', sourceId: 'libA' }, to: 'libpart' },
  { from: 'station', ref: { path: BOX_PATH }, to: 'pathbox' },
  { from: 'station', ref: { path: BOX_URL }, to: 'urlbox' },
  // Today's loader rule: a socket-override value resolves in the document that owns the socket.
  { from: 'robot', ref: { assetId: TOOL }, to: 'tool' },
  { from: 'cell', ref: { assetId: BOX }, to: 'box' },
];

type Stub = ExclusiveReferenceSource & { calls: string[]; onBytes?: (doc: string) => void };

function stubSource(docs: Map<string, ArrayBuffer>, edges: Edge[], token = 'tok1'): Stub {
  const calls: string[] = [];
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
  let stub: Stub | null = null;
  const src = defineExclusiveReferenceSource({
    token, rootDocumentId: 'station', documentIds: [...docs.keys()],
    lookup(ref: PlacementRef, from: string): string | null {
      calls.push(`lookup:${from}:${ref.catalogId || ref.url || ref.glbUrl}`);
      const hit = edges.find(e => e.from === from && (e.ref.assetId
        ? e.ref.assetId === ref.catalogId && (e.ref.providerId ?? '') === (ref.providerId ?? '') && (e.ref.sourceId ?? '') === (ref.sourceId ?? '')
        : !ref.catalogId && norm(e.ref.path ?? '') === norm(ref.url || ref.glbUrl || '')));
      return hit?.to ?? null;
    },
    bytes(doc: string): ArrayBuffer {
      calls.push(`bytes:${doc}`);
      stub?.onBytes?.(doc);
      const b = docs.get(doc);
      if (!b) throw new Error(`not in source: ${doc}`);
      return b.slice(0); // fresh, owned, transferable
    },
    keyFor: (doc) => `resolved:stub-source:${token}~${doc}:${doc}`,
    scopeFor: (doc) => ({ providerId: 'stub-source', sourceId: `${token}~${doc}` }),
    urlFor: (doc) => `rvstub:${token}~${doc}`,
  });
  stub = Object.assign(src, { calls }) as Stub;
  return stub;
}

async function buildDocs(): Promise<Map<string, ArrayBuffer>> {
  return new Map<string, ArrayBuffer>([
    ['station', await objectToGlb(stationTree())],
    ['robot', await objectToGlb(robotTree())],
    ['tool', await objectToGlb(leaf('Tool'))],
    ['cell', await objectToGlb(cellTree())],
    ['box', await objectToGlb(leaf('Box'))],
    ['libpart', await objectToGlb(leaf('LibPart'))],
    ['pathbox', await objectToGlb(leaf('PathBox'))],
    ['urlbox', await objectToGlb(leaf('UrlBox'))],
  ]);
}

// ─── Throwing world: every access outside the source is counted ─────────

const access = { fetch: [] as string[], library: [] as string[], reads: [] as string[] };
let cleanups: Array<() => void> = [];
let booted: Booted | null = null;

function throwingWorld(): void {
  const make = (id: string, kind: LibrarySource['kind']): LibrarySource => {
    const deny = (what: string): never => { access.library.push(`${id}:${what}`); throw new Error('library access under an exclusive source'); };
    return {
      id, label: id, kind, writable: false, loaded: true,
      listEntries: () => deny('list'),
      getEntry: (asset): LibraryCatalogEntry | null => deny(`getEntry:${asset}`),
      resolveAsset: async (asset) => deny(`resolve:${asset}`),
    };
  };
  const project = make('prj', 'project');
  cleanups.push(registerLibrarySourceProvider({ id: 'project', listSources: () => [project], subscribe: () => () => {} }));
  const lib = make('libA', 'url');
  cleanups.push(registerLibrarySourceProvider({ id: 'library-projects', listSources: () => [lib], subscribe: () => () => {} }));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    access.fetch.push(url);
    throw new Error(`fetch under an exclusive source: ${url}`);
  });
}

/**
 * plan-2810 B06/A1: a world whose project and library ANSWER (and count every read):
 * an expired binding that fell back to the ordinary resolver would read from here.
 * With `world.locked` every library/project call and every fetch THROWS and counts.
 */
const world = { locked: false };
function reachableWorld(docs: Map<string, ArrayBuffer>): void {
  const deny = (id: string, what: string): void => {
    if (!world.locked) return;
    access.library.push(`${id}:${what}`);
    throw new Error('library access under an expired source');
  };
  const make = (id: string, kind: LibrarySource['kind'], ids: Record<string, string>): LibrarySource => ({
    id, label: id, kind, writable: false, loaded: true,
    listEntries: () => { deny(id, 'list'); return Object.keys(ids).map(a => ({ id: a, name: a, category: 'custom' }) as LibraryCatalogEntry); },
    getEntry: (asset): LibraryCatalogEntry | null => { deny(id, `getEntry:${asset}`); return asset in ids ? { id: asset, name: asset, category: 'custom' } as LibraryCatalogEntry : null; },
    resolveAsset: async (asset) => {
      deny(id, `resolve:${asset}`);
      access.reads.push(`${id}:resolve:${asset}`);
      const url = URL.createObjectURL(new Blob([docs.get(ids[asset])!.slice(0)], { type: 'model/gltf-binary' }));
      return { url, revokeUrl: () => URL.revokeObjectURL(url) };
    },
  });
  const project = make('prj', 'project', { [ROBOT]: 'robot', [TOOL]: 'tool', [CELL]: 'cell', [BOX]: 'box' });
  cleanups.push(registerLibrarySourceProvider({ id: 'project', listSources: () => [project], subscribe: () => () => {} }));
  const lib = make('libA', 'url', { [LIB_PART]: 'libpart' });
  cleanups.push(registerLibrarySourceProvider({ id: 'library-projects', listSources: () => [lib], subscribe: () => () => {} }));
  const real = globalThis.fetch.bind(globalThis);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('blob:') && !world.locked) return real(input, init); // the reachable sources' own transport
    access.fetch.push(url);
    throw new Error(`network: ${url}`);
  });
}

/** Names of the materialised (registered) placements, nested ones included. */
function names(b: Booted): string[] {
  const p = b.h.viewer.placements;
  return p.placementEntries().filter(e => p.isPlacementRegistered(e.node)).map(e => e.node.name).sort();
}

async function openWith(src: Stub): Promise<Booted> {
  throwingWorld();
  booted = await bootRealLoaderViewer();
  await booted.h.viewer.loadModel(src.urlFor('station'), { data: src.bytes('station'), selfContained: true, referenceSource: src });
  await settle(booted);
  return booted;
}

afterEach(() => {
  booted?.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  vi.unstubAllGlobals();
  access.fetch.length = 0; access.library.length = 0; access.reads.length = 0;
  world.locked = false; resolver.locked = false; resolver.calls.length = 0;
  worker.failNext = 0; worker.refetched = 0;
  resetProblemsForTests();
});

describe('plan-2812 — exclusive reference source per open (seam contract)', () => {
  it('loads the root and its placements from the source without data or sidecar fetches (A16)', async () => {
    const src = stubSource(await buildDocs(), EDGES);
    throwingWorld();
    booted = await bootRealLoaderViewer();
    // Path references resolve against the source's opaque base, so the identity is the source URL.
    await booted.h.viewer.loadModel(src.urlFor('station'), { referenceSource: src });
    await settle(booted);
    expect(src.calls).toContain('bytes:station');
    expect(names(booted)).toEqual(['Cell', 'Flange', 'InnerBox', 'LibPart', 'PathBox', 'R1', 'R2', 'UrlBox'].sort());
    expect(booted.settled.at(-1)).toMatchObject({ aborted: false, missing: 0 });
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
  }, 120_000);

  it('answers every path alone: placements, nested, socket override, library, path, url, later switch-on, reload', async () => {
    const src = stubSource(await buildDocs(), EDGES);
    const b = await openWith(src);
    const v = b.h.viewer;

    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
    expect(v.placements.referenceSource).toBe(src);
    // Every cache entry is the source's key: no foreign hit, no core-invented key.
    const keys = v.placements.modelCache.knownEntries().map(e => e.key);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every(k => k.startsWith('resolved:stub-source:tok1~'))).toBe(true);
    // Both robots, the tool in R1's socket, the cell + its nested box, library part, path and url box.
    expect(names(b)).toEqual(['Cell', 'Flange', 'InnerBox', 'LibPart', 'PathBox', 'R1', 'R2', 'UrlBox'].sort());
    expect(b.settled.at(-1)).toMatchObject({ aborted: false, missing: 0 });
    // An authored nested reference is asked in the document that WRITES it (documents-projects 4); a
    // socket-override VALUE is asked in the document that OWNS the socket (`lookup:robot:…`), the loader
    // rule D36 keeps until plan-2813 — not the station that stores the override.
    expect(src.calls).toContain(`lookup:cell:${BOX}`);
    expect(src.calls).toContain(`lookup:robot:${TOOL}`);
    // The open's main document has the source's scope.
    expect(v.currentModelScope).toEqual(src.scopeFor('station'));

    // A placement switched on later: still the source only.
    const r3 = v.placements.placementEntries().find(e => e.node.name === 'R3')!;
    v.placements.setEnabledAssignments(new Map([[r3.occurrence, true]]));
    await v.placements.enablePlacement(r3);
    await settle(b);
    expect(names(b)).toContain('R3');
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);

    // reloadModel stays in the open and reads the main bytes from the source again.
    const before = src.calls.length;
    v.placements.modelCache.clearDecoded();
    await v.reloadModel();
    await settle(b);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
    expect(src.calls.slice(before)).toContain('bytes:station');
    expect(v.placements.referenceSource).toBe(src);

    // A NEW open ends the binding: nothing of the source leaks into it.
    await v.loadModel('other.glb', { data: await objectToGlb(group('Other')), selfContained: true });
    expect(v.placements.referenceSource).toBeNull();
    expect(v.currentModelScope).toBeNull();
  }, 240_000);

  it('a reference the source does not answer is missing, never a fallback', async () => {
    const src = stubSource(await buildDocs(), EDGES.filter(e => e.to !== 'libpart'));
    const b = await openWith(src);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
    expect(b.settled.at(-1)).toMatchObject({ missing: 1 });
    expect(names(b)).not.toContain('LibPart');
  }, 120_000);

  it('two opens: A has a waiting second job when B begins, B downloads (held), A is abandoned at once and its expired source refuses every later job, then B loads fully', async () => {
    // plan-2810 B06 / A1: the ordinary resolver is REACHABLE here (a project and a library that answer
    // and count) — an expired binding falling back to it would show up as an access, not as a throw.
    const src = stubSource(await buildDocs(), EDGES);
    const docs = await buildDocs();
    reachableWorld(docs);
    booted = await bootRealLoaderViewer();
    const b = booted;
    const v = b.h.viewer;
    // The host's own reference resolver (the last-resort source) counts and throws as well while locked.
    const deps = v.placements._deps as unknown as { resolveReference?: (ref: PlacementRef) => Promise<{ url: string } | null> };
    const hostResolve = deps.resolveReference;
    if (hostResolve) {
      deps.resolveReference = (ref) => {
        if (resolver.locked) { resolver.calls.push(`host:${ref.catalogId}`); throw new Error('host resolver asked under an expired source'); }
        return hostResolve(ref);
      };
    }

    // B's download: a controlled promise, started when B begins, released only by the test.
    let releaseB!: (bytes: ArrayBuffer) => void;
    const downloadB = new Promise<ArrayBuffer>(r => { releaseB = r; });
    let bArrived = false;
    void downloadB.then(() => { bArrived = true; });

    // Open A. Its first placed document's bytes are the moment B begins.
    let aSettled = false;
    const loadA = v.loadModel(src.urlFor('station'), { data: src.bytes('station'), selfContained: true, referenceSource: src })
      .then(() => 'loaded' as const, (e: unknown) => e)
      .finally(() => { aSettled = true; });
    let openB = -1;
    let atB: { doc: string; queued: string[]; aPending: boolean; callsBefore: number } | null = null;
    // Placements load deferred: the first placed document's bytes may come before OR after loadA
    // resolves. Wait for that event; the timeout only turns a hang into a clear failure.
    let began!: () => void;
    const bBegan = new Promise<void>(r => { began = r; });
    src.onBytes = (doc) => {
      if (doc === 'station' || openB >= 0) return;
      const entries = v.placements.placementEntries();
      const queued = [...v.placements._materializing.keys()].map(id => entries.find(e => e.id === id)?.node.name ?? id);
      atB = { doc, queued, aPending: !aSettled, callsBefore: src.calls.length };
      openB = v.beginDocumentOpen();
      began();
    };
    const outcomeA = await loadA;
    await Promise.race([bBegan, new Promise((_, fail) => setTimeout(() => fail(new Error('A never read a placed document')), 60_000))]);

    // A had a WAITING second job when B began: a different group, queued, whose bytes were never read.
    expect(atB).not.toBeNull();
    const at = atB!;
    expect(at.doc).toBe('robot');
    expect(at.queued).toEqual(expect.arrayContaining(['R1', 'R2', 'Cell', 'LibPart']));
    expect(openB).toBeGreaterThan(0);
    // Only the expected cancellation of A: aborted if A's load was still running when B began, else loaded.
    if (at.aPending) expect(outcomeA).toBeInstanceOf(LoadAbortedError);
    else expect(outcomeA).toBe('loaded');

    // While B is still downloading, A is abandoned at once: its queue drains without B.
    const first = await Promise.race([
      v.placements.whenMaterialized().then(() => 'A abandoned' as const),
      downloadB.then(() => 'B arrived' as const),
    ]);
    expect(first).toBe('A abandoned');
    expect(bArrived).toBe(false);
    expect(v.placements.progress.pending).toBe(0);
    // No later job of A reached the source (the waiting groups, the socket tool, the cell's box).
    expect(src.calls.slice(at.callsBefore).filter(c => c.startsWith('bytes:'))).toEqual([]);
    expect(src.calls).not.toContain('bytes:cell');
    expect(v.placements.referenceSource).toBeNull();

    // A1: still before B arrived, A's scene stands with its EXPIRED source. Every later job is refused
    // before any resolver: resolver, fetch, library and project throw and count — zero accesses.
    world.locked = true;
    resolver.locked = true;
    const r3 = v.placements.placementEntries().find(e => e.node.name === 'R3');
    expect(r3).toBeDefined();
    v.placements.setEnabledAssignments(new Map([[r3!.occurrence, true]]));
    await expect(v.placements.enablePlacement(r3!)).rejects.toThrow('The opened document changed.');
    // The same entry queued directly (the path of nested, re-resolved and socket jobs): it captures the
    // EXPIRED binding and is abandoned before any resolver — R3 never materialises.
    markDeferredPlacement(r3!.node, r3!.occurrence);
    v.placements.materializeDeferred([r3!]);
    await v.placements.whenMaterialized();
    expect(v.placements.isPlacementRegistered(r3!.node)).toBe(false);
    // A prefetch, a direct ask and the preview instancer of the expired scene.
    v.placements.prefetch({ catalogId: ROBOT, glbUrl: '' });
    v.placements.prefetch({ catalogId: LIB_PART, glbUrl: '', providerId: 'library-projects', sourceId: 'libA' }, { bake: true });
    expect(v.placements.sourceOf({ catalogId: LIB_PART, glbUrl: '', providerId: 'library-projects', sourceId: 'libA' }, null)).toBeNull();
    await expect(v.placements.resolveBaked({ catalogId: ROBOT, glbUrl: '' })).rejects.toThrow('The opened document changed.');
    const preview = v.placements.createPreviewInstancer();
    expect(preview.sourceOf({ catalogId: ROBOT, glbUrl: '' }, null)).toBeNull();
    await expect(preview.resolveBaked({ catalogId: ROBOT, glbUrl: '' })).rejects.toThrow('The opened document changed.');
    await v.placements.whenMaterialized();
    expect(resolver.calls).toEqual([]);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
    expect(access.reads).toEqual([]);
    expect(src.calls.slice(at.callsBefore).filter(c => c.startsWith('bytes:'))).toEqual([]);
    expect(bArrived).toBe(false);
    world.locked = false;
    resolver.locked = false;

    // B arrives and loads completely as an ordinary document of its own open: the normal resolver is back.
    releaseB(docs.get('station')!.slice(0));
    const loadB = await v.loadModel('b.glb', { data: await downloadB, selfContained: true, openContext: { openId: openB } })
      .then(() => 'loaded' as const, (e: unknown) => e);
    expect(loadB).toBe('loaded');
    await settle(b);
    expect(v.documentOpenId).toBe(openB);
    expect(v.placements.referenceSource).toBeNull();
    expect(access.reads).toContain(`prj:resolve:${ROBOT}`);
    expect(names(b)).toEqual(expect.arrayContaining(['R1', 'R2', 'Cell', 'InnerBox', 'LibPart']));
  }, 180_000);

  it('a signature-worker failure re-reads the bytes from the source, never from the url', async () => {
    const src = stubSource(await buildDocs(), EDGES);
    worker.failNext = 2; // the main document and the first placed document
    const b = await openWith(src);
    expect(worker.refetched).toBe(2);
    expect(access.fetch).toEqual([]);
    expect(src.calls.filter(c => c === 'bytes:station').length).toBe(2);
    expect(b.settled.at(-1)).toMatchObject({ missing: 0 });
  }, 120_000);

  it('without a source nothing changes: no binding, url keys as before', async () => {
    booted = await bootRealLoaderViewer();
    const v = booted.h.viewer;
    await v.loadModel('plain.glb', { data: await objectToGlb(group('Plain')), selfContained: true });
    expect(v.placements.referenceSource).toBeNull();
    expect(v.placements.keyOf({ catalogId: '', glbUrl: 'https://example.invalid/a.glb' }, null)).toBe('https://example.invalid/a.glb');
  }, 60_000);
});
