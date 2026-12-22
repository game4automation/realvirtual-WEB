// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 1 step 2b-1 — the integration PAYLOAD and the comparison before the change.
 *
 * "Integrate reference" serialises the EFFECTIVE source tree of the library part once
 * (`rv-integrate-payload.ts`), stores it under the sha256 of its own bytes in the
 * content-addressed GLB cache and writes that hash into the marker op. A bake, a redo and the
 * replay of a restored op log read the payload by it; the library is never asked again. Before
 * anything is changed the freshly read part is compared with what the visible placement stands on
 * (digest, registry hash, `.kin.json` sidecar) — and that comparison must leave the baked entry of
 * the placement alone.
 *
 * Real viewer, real SceneStore with planner, real OPFS blob store (the cache the payload lives in).
 * No wall-clock waits.
 *
 * Rules touched: contract-node-identity 3 (the same ids from the same payload), 6 (the derived ids
 * of an integration), 7 (id index after every step), 12 (the op log is the truth; the payload is a
 * cache of what a marker stands for); contract-bake-picking 1 and 2 (the view changes only by
 * loading bytes through the one recipe; the payload uses the existing export path, no second bake);
 * contract-documents-projects 5 (nothing here deletes document bytes).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Group, Scene, type Object3D } from 'three';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { LIBRARY_PART_CHANGED } from '../src/core/hmi/scene/scene-base-switch-apply';
import { INTEGRATE_PAYLOAD_QUALITY, parsePayload, serialisePayload } from '../src/core/hmi/scene/rv-integrate-payload';
import { IntegratePayloadMissingError } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { clearAllBlobs, deleteBlob, listBlobs } from '../src/core/storage/rv-opfs-blobs';
import { cadGlbOpfsKey, getCadGlb, sha256Hex } from '../src/core/import/rv-cad-glb-cache';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { decodeSourceIds } from '../src/core/engine/rv-integrated-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { carryIntegrationSource, integrationSourceOf, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { integrateReferenceNode } from '../src/core/engine/rv-reference-integrate';
import { byteOriginOf, carryByteOrigin } from '../src/core/engine/rv-script-trust';
import { resetSidecarProbeCache } from '../src/core/engine/rv-scene-loader';
import { clearAssetHashes, setAssetHash } from '../src/core/library/rv-asset-hash-registry';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { integratedNodeId } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import type { RvIntegrateReferenceOp, RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  SLIDE_NODE_ID, bootRealLoaderViewer, dataUrlOf, findByName, jsonNodes, makeOuter, makeSignalInner, referenceNode,
  type Booted,
} from './helpers/nested-placement-fixture';

const DOC_ID = 'doc_payload_2492';
const DOC_PATH = 'scenes/Payload2492.glb';
const CLEAN = { unindexed: [], stale: [], wrong: [] };

const cellId = (i: number): string => `plc-cell-${String.fromCharCode(97 + i)}`;
const cellName = (i: number): string => `Cell_${String.fromCharCode(65 + i)}`;
const CELL_A = cellId(0);
const CELL_B = cellId(1);
const SLIDE_A = integratedNodeId(CELL_A, SLIDE_NODE_ID);

/** The part the layout places: a data: url (no registry, no sidecar) unless a test passes its own. */
let innerUrl = '';
const HTTP_PART = 'http://rv-test.invalid/p2492/cell.glb';
const HTTP_SIDECAR = 'http://rv-test.invalid/p2492/cell.kin.json';

async function layoutDocument(url: string, count = 2): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'Layout';
  for (let i = 0; i < count; i++) {
    root.add(referenceNode(cellName(i), cellId(i), url, true, [10 * (i + 1), 0, 5 * i], 'cat:cell'));
  }
  return objectToGlb(root);
}

let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;

type Viewer = Booted['h']['viewer'];
interface World { viewer: Viewer; store: SceneStore; planner: LayoutPlannerPlugin; sw: SceneBaseSwitch }

async function bootWorld(fileBytes: ArrayBuffer | Uint8Array): Promise<World> {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
  const planner = new LayoutPlannerPlugin();
  viewer.use(planner);
  const copy = new Uint8Array(fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes));
  project = installFakeDocumentProject({
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Payload2492', section: 'scenes' } as never],
    files: { [DOC_PATH]: copy.slice() },
  });
  store = new SceneStore(viewer);
  await store.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  return { viewer, store, planner, sw: await store.baseSwitch() };
}

/** The tab closes: viewer, store and project go; the browser's storage (the payload cache) stays. */
function teardown(): void {
  store?.dispose(); store = null;
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
}

let opSeq = 0;
function op<T extends Record<string, unknown>>(body: T): RvScenePrimitiveOp {
  return { id: `op_payload_${++opSeq}`, ts: Date.now(), schemaV: 1, ...body } as unknown as RvScenePrimitiveOp;
}

type Priv = { _bakeCurrent(): Promise<Uint8Array | null>; _ensureBaseBytes(): Promise<ArrayBuffer | null> };
const priv = (s: SceneStore): Priv => s as unknown as Priv;

async function integrate(w: World, ids: string[], opts?: { all?: boolean; recursive?: boolean }): Promise<void> {
  await w.sw.integrate(ids, opts);
  await w.viewer.whenSceneReady();
  await w.sw.bases.settled();
}

const markers = (w: World): RvIntegrateReferenceOp[] =>
  w.store.document.ops.filter((o): o is RvIntegrateReferenceOp => o.kind === 'integrateReference');

function slideOf(w: World, cell: string): { node: Object3D; path: string } {
  const node = findByName(findByName(w.viewer.currentModelRoot!, cell)!, 'Slide')!;
  return { node, path: w.viewer.registry!.getPathForNode(node)! };
}
const setSpeed = (path: string, value: number, prev: number): RvScenePrimitiveOp =>
  op({ kind: 'setField', nodePath: path, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev });

const jsonOf = (bytes: ArrayBuffer | Uint8Array): Record<string, unknown> =>
  parseGlbChunks(bytes instanceof Uint8Array ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer : bytes).json as Record<string, unknown>;

const authoredId = (node: Record<string, unknown>): string | undefined =>
  (node.extras as { realvirtual?: { NodeId?: string } } | undefined)?.realvirtual?.NodeId;

async function integratedFile(w: World) {
  const { scenes, nodes } = jsonOf((await priv(w.store)._ensureBaseBytes())!) as {
    scenes: Array<{ extras: { realvirtual: { IntegratedSources: Record<string, string> } } }>;
    nodes: Array<Record<string, unknown>>;
  };
  const ids = nodes.map(authoredId).filter(Boolean);
  expect(new Set(ids).size, 'unique NodeIds in the saved document').toBe(ids.length);
  return { nodes, ids, sources: scenes[0].extras.realvirtual.IntegratedSources };
}

/** The payload entry of `sha` in the content-addressed cache. */
const payloadEntry = (sha: string): Promise<ArrayBuffer | null> => getCadGlb(sha, INTEGRATE_PAYLOAD_QUALITY);

function placedIds(w: World): string[] { return w.planner.store.getSnapshot().placed.map((p) => p.id).sort(); }
function refFor(): { catalogId: string; glbUrl: string } { return { catalogId: 'cat:cell', glbUrl: innerUrl }; }

const realFetch = globalThis.fetch;
let sidecarText: string | null = null;
function stubSidecarServer(partBytes: ArrayBuffer): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === HTTP_PART) return new Response(partBytes.slice(0), { status: 200, headers: { 'content-type': 'model/gltf-binary' } });
    if (url === HTTP_SIDECAR) {
      return sidecarText === null
        ? new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
        : new Response(sidecarText, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}

beforeEach(async () => {
  localStorage.clear();
  await clearAllBlobs();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearAllProblems();
  clearSceneSyncNotices();
  clearAssetHashes();
  resetSidecarProbeCache();
  sidecarText = null;
  await __clearDraftStoresForTests();
  if (!innerUrl) innerUrl = dataUrlOf(await objectToGlb(makeSignalInner()));
});

afterEach(async () => {
  teardown();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  clearAssetHashes();
  resetSidecarProbeCache();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  clearSceneSyncNotices();
  localStorage.clear();
  await clearAllBlobs();
});

describe('plan-2492 2b-1 — the op carries a real payload hash, the bytes are in the cache', () => {
  it('1) failures leave no payload cache entry; a successful retry stores the same deterministic hash', async () => {
    const w = await bootWorld(await layoutDocument(innerUrl));
    const before = new Set(await listBlobs());
    const apply = vi.spyOn(w.store, 'applyOp');
    const failedPayloads: string[] = [];
    for (const stage of ['applyOp', 'reload'] as const) {
      const message = `late integration failure at ${stage}`;
      const firstCall = apply.mock.calls.length;
      if (stage === 'applyOp') apply.mockRejectedValueOnce(new Error(message));
      else vi.spyOn(w.sw, 'reproject').mockRejectedValueOnce(new Error(message));
      await expect(integrate(w, [CELL_A]), `${stage}: reject without caching the staged payload`).rejects.toThrow(message);
      await w.viewer.whenSceneReady();
      const attempted = apply.mock.calls.slice(firstCall).map(([op]) => op)
        .find((op): op is RvIntegrateReferenceOp => op.kind === 'integrateReference');
      expect(attempted, `${stage}: marker was attempted with a staged session payload`).toBeDefined();
      expect(markers(w), `${stage}: the rejected marker is not recorded`).toEqual([]);
      expect(w.sw.payloadBytes.size, `${stage}: no session accelerator can stand in for the real cache`).toBe(0);
      const sha256 = attempted!.references[0].payloadSha256;
      const cached = await payloadEntry(sha256);
      expect(cached, `${stage}: no unreferenced content-addressed payload is written`).toBeNull();
      failedPayloads.push(sha256);
    }
    await integrate(w, [CELL_A]);
    const [marker] = markers(w);
    expect(marker.references, 'successful retry has exactly one reference payload').toHaveLength(1);
    const { payloadSha256, sourceSha256 } = marker.references[0];
    expect(payloadSha256, 'a real hash, never empty').toMatch(/^[0-9a-f]{64}$/);
    expect(sourceSha256, `successful retry source fingerprint=${sourceSha256}`).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceSha256, 'the source is the library bytes, the payload a different file').not.toBe(payloadSha256);

    const bytes = await payloadEntry(payloadSha256);
    expect(bytes, 'the payload is in the content-addressed cache').not.toBeNull();
    for (const failed of failedPayloads) {
      expect(payloadSha256, `successful retry hash matches failed attempt ${failed}`).toBe(failed);
    }
    expect(await sha256Hex(bytes!), 'the key is the sha256 of the bytes').toBe(payloadSha256);
    const key = await cadGlbOpfsKey(payloadSha256, INTEGRATE_PAYLOAD_QUALITY);
    const added = (await listBlobs()).filter((k) => !before.has(k));
    expect(added, 'the entry is a new blob under exactly that key').toContain(key);
    expect(added.filter(k => k === key), 'only the successful retry writes one physical payload blob').toHaveLength(1);
    // The payload is a GLB of the part and carries the part's identities as authored NodeIds.
    const ids = jsonNodes(bytes!).map(authoredId).filter(Boolean);
    expect(ids, `payload authored ids=${JSON.stringify(ids)}`).toContain(SLIDE_NODE_ID);
    expect(new Set(ids).size, 'ids are unique in the payload').toBe(ids.length);
    expect(await w.viewer.registry!.auditIdIndex(), 'id index after successful retry').toEqual(CLEAN);
  }, 300_000);

  it('2) two placements of one source in ONE marker share ONE payload and the geometry', async () => {
    // reference: one occurrence integrated (the other stays a reference node, no geometry in the file)
    let w = await bootWorld(await layoutDocument(innerUrl));
    await integrate(w, [CELL_A]);
    const one = jsonOf((await priv(w.store)._ensureBaseBytes())!) as { accessors?: unknown[]; meshes?: unknown[] };
    teardown();
    await clearAllBlobs();

    w = await bootWorld(await layoutDocument(innerUrl));
    const before = new Set(await listBlobs());
    await integrate(w, [CELL_A, CELL_B], { all: true });
    const [marker] = markers(w);
    expect(marker.references.map((r) => r.address)).toEqual([`#${CELL_A}`, `#${CELL_B}`]);
    expect(marker.references[0].payloadSha256).toBe(marker.references[1].payloadSha256);
    const payloadKey = await cadGlbOpfsKey(marker.references[0].payloadSha256, INTEGRATE_PAYLOAD_QUALITY);
    const added = (await listBlobs()).filter((k) => !before.has(k));
    expect(added.filter((k) => k === payloadKey), 'one entry for the one source').toHaveLength(1);
    const two = jsonOf((await priv(w.store)._ensureBaseBytes())!) as { accessors?: unknown[]; meshes?: unknown[] };
    expect(two.meshes?.length, 'geometry stays shared: as many meshes as one occurrence').toBe(one.meshes?.length);
    expect(two.accessors?.length, 'and as many accessors').toBe(one.accessors?.length);
  }, 300_000);

  it('3) replay without any held bytes: the log and the cache alone give the same file as the continuous run', async () => {
    const docBytes = await layoutDocument(innerUrl);
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    const continuous = (await priv(w.store)._bakeCurrent())!;
    const log = JSON.parse(JSON.stringify(w.store.document.ops)) as RvScenePrimitiveOp[];
    expect(log.map((o) => o.kind)).toEqual(['integrateReference', 'setField']);
    teardown();

    // A new session: a fresh viewer, a fresh store, the ORIGINAL file; only the log and the cache survive.
    w = await bootWorld(docBytes);
    expect(w.sw.payloadBytes.size, 'nothing held').toBe(0);
    expect(w.sw.held.size).toBe(0);
    const decodeFresh = vi.spyOn(w.viewer.placements, 'decodeFreshModel');
    for (const entry of log) await w.store.applyOp(entry);
    await w.viewer.whenSceneReady();
    expect(decodeFresh, 'the library was not asked').not.toHaveBeenCalled();
    expect(w.sw.payloadBytes.size, 'the replay did not need the accelerator').toBe(0);
    const replayed = (await priv(w.store)._bakeCurrent())!;

    const a = jsonOf(continuous) as { nodes: unknown[] };
    const b = jsonOf(replayed) as { nodes: unknown[] };
    const idsOf = (j: { nodes: unknown[] }): string[] => (j.nodes as Array<{ extras?: { realvirtual?: { NodeId?: string } } }>)
      .map((n) => n.extras?.realvirtual?.NodeId).filter((x): x is string => !!x).sort();
    expect(idsOf(b), 'the same ids').toEqual(idsOf(a));
    expect(idsOf(b)).toContain(SLIDE_A);
    expect(JSON.stringify(b.nodes), 'the same nodes, component values included').toBe(JSON.stringify(a.nodes));
    expect(jsonNodes(replayed).find((n) => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === SLIDE_A)
      ?.extras).toMatchObject({ realvirtual: { Drive: { TargetSpeed: 700 } } });
    expect(await w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);

  it('4) a missing payload refuses the bake: nothing changes, the library is not asked', async () => {
    const w = await bootWorld(await layoutDocument(innerUrl));
    await integrate(w, [CELL_A]);
    const [marker] = markers(w);
    const sha = marker.references[0].payloadSha256;
    await w.store.undo();
    await w.viewer.whenSceneReady();
    expect(w.store.document.ops).toHaveLength(0);
    // The marker's bytes AND its payload are gone: the redo has to bake again and cannot.
    w.sw.held.delete(marker.id);
    w.sw.bases.drop(marker.id);
    await w.sw.bases.settled();
    w.sw.payloadBytes.clear();
    await deleteBlob(await cadGlbOpfsKey(sha, INTEGRATE_PAYLOAD_QUALITY));
    expect(await payloadEntry(sha)).toBeNull();

    const decodeFresh = vi.spyOn(w.viewer.placements, 'decodeFreshModel');
    const peek = vi.spyOn(w.viewer.placements, 'sourceOf');
    await expect(w.sw.applyBaseSwitch(marker, 'forward')).rejects.toBeInstanceOf(IntegratePayloadMissingError);
    await w.store.redo().catch(() => undefined);
    await w.viewer.whenSceneReady();
    expect(w.store.document.ops, 'the document did not record the marker').toHaveLength(0);
    expect(placedIds(w), 'both placements are still placements').toEqual([CELL_A, CELL_B]);
    expect(decodeFresh, 'nothing was read from the current library').not.toHaveBeenCalled();
    expect(peek).not.toHaveBeenCalled();
    expect(await w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);
});

const httpRef = (): { catalogId: string; glbUrl: string } => ({ catalogId: 'cat:cell', glbUrl: HTTP_PART });
/** A layout of two cells of the SAME part, served over http (a registry key and a sidecar probe exist). */
async function httpWorld(sidecar?: unknown, opts?: { registerHash?: boolean }): Promise<World> {
  const part = await objectToGlb(makeSignalInner());
  stubSidecarServer(part);
  sidecarText = sidecar === undefined ? null : JSON.stringify(sidecar);
  // The catalog knows the part under the hash of its bytes (what a real library does).
  if (opts?.registerHash) setAssetHash(HTTP_PART, { sha256: await sha256Hex(part) });
  return bootWorld(await layoutDocument(HTTP_PART));
}

describe('plan-2492 2b-1 — the comparison before the change', () => {
  it('5a) a part the registry now knows under another hash: abort before any change, nothing stored', async () => {
    const w = await httpWorld(undefined, { registerHash: true });
    const instancer = w.viewer.placements;
    expect(instancer.peekBaked(httpRef(), null), 'the placement is materialised').toBeDefined();
    const blobsBefore = new Set(await listBlobs());
    // Measured: the model cache hears this change itself (its registry listener is synchronous) and retires
    // the baked entry right here, before any command. What follows must not add to it.
    setAssetHash(HTTP_PART, { sha256: 'f'.repeat(64) });
    const bakedAfterRegistry = instancer.peekBaked(httpRef(), null);
    const bakesBefore = instancer.modelCache.bakeCount;

    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(LIBRARY_PART_CHANGED);
    expect(w.store.document.ops, 'the log is empty').toHaveLength(0);
    expect(placedIds(w), 'the placements are still there').toEqual([CELL_A, CELL_B]);
    expect(findByName(w.viewer.currentModelRoot!, 'Cell_A'), 'and on screen').not.toBeNull();
    expect(instancer.peekBaked(httpRef(), null), 'the command did not touch the cache').toBe(bakedAfterRegistry);
    expect(instancer.modelCache.bakeCount).toBe(bakesBefore);
    expect(w.sw.payloadBytes.size).toBe(0);
    expect((await listBlobs()).filter((k) => !blobsBefore.has(k)), 'no payload was stored').toEqual([]);
  }, 300_000);

  it('5b) bytes that differ from the placement: abort, and the read left the baked entry alone', async () => {
    const w = await bootWorld(await layoutDocument(innerUrl));
    const instancer = w.viewer.placements;
    const bakedBefore = instancer.peekBaked(refFor(), null);
    expect(bakedBefore).toBeDefined();
    const real = instancer.decodeFreshModel.bind(instancer);
    vi.spyOn(instancer, 'decodeFreshModel').mockImplementation(async (ref, opts) => {
      const tree = await real(ref, opts);
      carryByteOrigin(tree, { ...byteOriginOf(tree), digest: 'e'.repeat(64) });
      return tree;
    });
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(LIBRARY_PART_CHANGED);
    expect(w.store.document.ops).toHaveLength(0);
    expect(placedIds(w)).toEqual([CELL_A, CELL_B]);
    expect(instancer.peekBaked(refFor(), null), 'the baked entry is still the one on screen').toBe(bakedBefore);
    expect(w.sw.payloadBytes.size).toBe(0);
  }, 300_000);

  it('5c) why the read is read-only: the gate of the plain fresh decode retires the baked entry, the read-only one does not', async () => {
    const w = await httpWorld();
    const instancer = w.viewer.placements;
    const kept = instancer.peekBaked(httpRef(), null);
    expect(kept).toBeDefined();
    // The state the gate looks at (the registry names a hash the cache did not request under) WITHOUT the
    // synchronous registry notification, which would retire the entry by itself: the cache's listener is
    // taken off, so only the gate inside the decode can see the change.
    (instancer.modelCache as unknown as { _unsubscribeHashes: (() => void) | null })._unsubscribeHashes?.();
    setAssetHash(HTTP_PART, { sha256: byteOriginOf(kept).digest! });
    await instancer.decodeFreshModel(httpRef(), { scope: null, readOnly: true });
    expect(instancer.peekBaked(httpRef(), null), 'readOnly: kept').toBe(kept);
    await instancer.decodeFreshModel(httpRef(), { scope: null });
    expect(instancer.peekBaked(httpRef(), null), 'the gate of the plain decode retired it').toBeUndefined();
  }, 300_000);
});

describe('plan-2492 2b-1 — the sidecar', () => {
  const sidecarWorld = (): Promise<World> => httpWorld({ drives: [{ target: 'Tool', direction: 'LinearX', speed: 100 }] });

  it('6a) the payload holds the effect of the sidecar that was read when integrating', async () => {
    const w = await sidecarWorld();
    expect(w.viewer.placements.peekBaked(httpRef(), null), 'the placement came from the http part').toBeDefined();
    await integrate(w, [CELL_A]);
    const [marker] = markers(w);
    const bytes = (await payloadEntry(marker.references[0].payloadSha256))!;
    const tree = await parsePayload(bytes);
    const tool = findByName(tree, 'Tool');
    expect((tool?.userData.realvirtual as { Drive?: unknown } | undefined)?.Drive, 'the Drive the sidecar declares is IN the payload').toBeTruthy();
    // ...and so in the file, on the derived node, without asking the sidecar again.
    const file = jsonNodes((await priv(w.store)._ensureBaseBytes())!);
    const driveNodes = file.filter((n) => (n.name === 'Tool') && (n.extras as { realvirtual?: { Drive?: unknown } })?.realvirtual?.Drive);
    expect(driveNodes.length).toBe(1);
  }, 300_000);

  it('6b) a sidecar that changed since the load: abort before any change', async () => {
    const w = await sidecarWorld();
    const instancer = w.viewer.placements;
    const bakedBefore = instancer.peekBaked(httpRef(), null);
    // The probe cache is the only reason a session sees one sidecar: forget it and serve another.
    resetSidecarProbeCache();
    sidecarText = JSON.stringify({ drives: [{ target: 'Tool', direction: 'LinearX', speed: 999 }] });
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(LIBRARY_PART_CHANGED);
    expect(w.store.document.ops).toHaveLength(0);
    expect(placedIds(w)).toEqual([CELL_A, CELL_B]);
    expect(instancer.peekBaked(httpRef(), null)).toBe(bakedBefore);
  }, 300_000);
});

describe('plan-2492 2b-1 — serialising is faithful and leaves the tree alone', () => {
  it('keeps a neutral wrapper without a distinct file scene id anonymous across the payload round trip', async () => {
    const wrapper = new Group(); wrapper.name = 'Cell';
    const part = makeSignalInner(); part.position.x = 0.5;
    setNodeId(part, 'part-root');
    wrapper.add(part);
    expect(identityIdOf(wrapper)).toBeNull();
    const payload = await serialisePayload(wrapper);
    const parsed = await parsePayload(payload.bytes);
    expect(identityIdOf(parsed)).toBeNull();
    expect(identityIdOf(parsed.children[0])).toBe('part-root');
    expect(parsed.children[0].position.x).toBeCloseTo(0.5);
  });

  it('the parsed payload has the identities of the source tree and the source tree is not modified', async () => {
    const w = await bootWorld(await layoutDocument(innerUrl));
    const tree = await w.viewer.placements.decodeFreshModel(refFor(), { scope: null, readOnly: true });
    const idsOf = (root: Object3D): Array<[string, string | null]> => {
      const out: Array<[string, string | null]> = [];
      root.traverse((n) => out.push([n.name, identityIdOf(n)]));
      return out;
    };
    const before = idsOf(tree);
    const userDataBefore = JSON.stringify(tree.userData);
    const payload = await serialisePayload(tree);
    expect(idsOf(tree), 'the caller\'s tree keeps its seeded ids').toEqual(before);
    expect(JSON.stringify(tree.userData)).toBe(userDataBefore);
    const parsed = await parsePayload(payload.bytes);
    expect(idsOf(parsed).filter(([, id]) => id).map(([, id]) => id).sort()).toEqual(before.filter(([, id]) => id).map(([, id]) => id).sort());
    expect(byteOriginOf(tree).digest, 'the digest of the library bytes is not the payload hash').not.toBe(payload.sha256);
  }, 300_000);
});

describe('plan-2492 2b-2 — original identity and every recursive file survive the payload', () => {
  it('migrates Unity paths before serialisation, using the original file identity retained across a neutral-root wrapper', async () => {
    const part = makeSignalInner(); part.position.x = 1.5;
    const link = new Group(); link.name = 'Link';
    link.userData.realvirtual = { Gripper: {
      Part: { type: 'ComponentReference', path: 'SignalCell' },
      Target: { type: 'ComponentReference', path: 'SignalCell/Slide', componentType: 'Drive' },
      Missing: { type: 'ComponentReference', path: 'Wrong/Slide', componentType: 'Drive' },
    } };
    part.add(link);
    const fileScene = new Scene(); fileScene.name = 'AuxScene'; fileScene.add(part);
    fileScene.userData.realvirtual = { IntegratedSources: { 'archived-sha': 'j["old-root"]' } };
    const url = dataUrlOf(await objectToGlb(fileScene));
    const w = await bootWorld(await layoutDocument(url, 1));
    const tree = await w.viewer.placements.decodeFreshModel({ catalogId: 'cat:cell', glbUrl: url }, { scope: null, readOnly: true });
    const file = w.viewer.placements.modelCache.decodedFileOf(tree)!;
    expect(file.identity, 'the cache retains the original file record across unwrapping').not.toBeNull();
    const { rootId, contentRootId } = file.identity!;
    expect(identityIdOf(tree), 'the wrapper replaces the removed file scene').toBe(rootId);
    expect(contentRootId).not.toBe(rootId);
    expect(identityIdOf(tree.children[0])).toBe(contentRootId);
    expect(file.extras).toMatchObject({
      realvirtual: { IntegratedSources: { 'archived-sha': 'j["old-root"]' } },
    });
    carryIntegrationSource({ ...integrationSourceOf(tree), identity: file.identity });
    const before = JSON.stringify(tree.toJSON());
    const payload = await serialisePayload(tree);
    expect(jsonNodes(payload.bytes).filter(n => authoredId(n) === rootId)).toHaveLength(1);
    const parsed = await parsePayload(payload.bytes);
    expect(identityIdOf(parsed)).toBe(rootId);
    const migrated = findByName(parsed, 'Link')!.userData.realvirtual.Gripper;
    expect(migrated.Part).toMatchObject({ address: `#${contentRootId}` });
    expect(migrated.Target).toMatchObject({ address: `#${SLIDE_NODE_ID}` });
    expect(migrated.Missing).toMatchObject({ unresolvedPath: 'Wrong/Slide', reason: 'missing' });
    expect(JSON.stringify(tree.toJSON())).toBe(before);

    // The scene merges into the placement. The transformed part stays a separate addressable child.
    await integrate(w, [CELL_A]);
    const { nodes, ids, sources } = await integratedFile(w);
    const { sourceSha256 } = markers(w)[0].references[0];
    const sourceIds = decodeSourceIds(sources[sourceSha256]);
    expect(sourceIds[0], 'the merged source root is the original scene').toBe(rootId);
    expect(sourceIds.filter(id => id === rootId)).toHaveLength(1);
    expect(ids).not.toContain(rootId);
    const partId = integratedNodeId(CELL_A, contentRootId);
    const placement = nodes.find(n => authoredId(n) === CELL_A)!;
    expect(placement.extras).toMatchObject({ realvirtual: { IntegratedReference: { RootMerges: true } } });
    const partIndex = nodes.findIndex(n => authoredId(n) === partId);
    expect(partIndex).toBeGreaterThanOrEqual(0);
    expect(placement.children).toContain(partIndex);
    expect(nodes.find(n => n.name === 'Link')?.extras).toMatchObject({
      realvirtual: { Gripper: { Part: { address: `#${partId}` }, Target: { address: `#${SLIDE_A}` } } },
    });
    expect(w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);

  it.each([
    { which: 'both', both: true },
    { which: 'only A', both: false },
  ])('two placements of a wrapped file share one source archive when integrating $which', async ({ both }) => {
    const rootId = 'file-scene', partId = 'part-root';
    const scene = new Scene(); scene.name = 'AuxScene'; setNodeId(scene, rootId);
    const part = makeSignalInner(); part.position.x = 1.5; setNodeId(part, partId);
    scene.add(part);
    const url = dataUrlOf(await objectToGlb(scene));
    const w = await bootWorld(await layoutDocument(url, 2));
    const checkPlacedB = () => {
      const registry = w.viewer.registry!;
      const b = registry.getNodeByAddress(CELL_B);
      expect(b).not.toBeNull();
      expect(registry.contentRootIdOf(b!)).toBe(rootId);
      expect(registry.identityOfOccurrence(CELL_B)?.contentRootId).toBe(partId);
      expect(registry.getNodeByAddress(rootId, CELL_B)).toBe(b);
    };
    checkPlacedB();
    const selected = both ? [CELL_A, CELL_B] : [CELL_A];
    await integrate(w, selected, { all: both });
    const { ids, sources } = await integratedFile(w);
    const { references } = markers(w)[0];
    expect(references.map(r => r.address)).toEqual(selected.map(id => `#${id}`));
    const { sourceSha256 } = references[0];
    expect(Object.keys(sources)).toEqual([sourceSha256]);
    expect(decodeSourceIds(sources[sourceSha256]).filter(id => id === rootId)).toHaveLength(1);
    expect(ids).not.toContain(rootId);
    for (const id of selected) {
      expect(ids).toContain(id);
      expect(ids).toContain(integratedNodeId(id, partId));
      expect(w.viewer.registry!.hasOccurrence(id)).toBe(false);
    }
    if (!both) {
      expect(ids).not.toContain(integratedNodeId(CELL_B, partId));
      checkPlacedB();
    }
    expect(w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);

  it('captures two nested files and replays the complete operation without source access', async () => {
    const bottomUrl = dataUrlOf(await objectToGlb(makeSignalInner()));
    // Each file must own content: a wrapper containing only one empty reference is
    // peeled by the normal loader before the integration command ever runs.
    const middle = makeOuter('Middle', [{ name: 'Bottom', id: 'b', url: bottomUrl, planner: false, pos: [0, 0, 0], assetId: 'bottom' }]);
    const middleUrl = dataUrlOf(await objectToGlb(middle));
    const outer = makeOuter('Outer', [{ name: 'Middle', id: 'c', url: middleUrl, planner: false, pos: [0, 0, 0], assetId: 'middle' }]);
    const outerUrl = dataUrlOf(await objectToGlb(outer));
    const originalBytes = await layoutDocument(outerUrl, 1);
    let w = await bootWorld(originalBytes);
    expect(w.viewer.registry!.getNodeByAddress(SLIDE_NODE_ID, `${CELL_A}/c/b`), 'the fixture loads both nested occurrences').not.toBeNull();
    await integrate(w, [CELL_A], { recursive: true });
    const marker = structuredClone(markers(w)[0]);
    expect(marker.recursive).toBe(true);
    const expected = integratedNodeId(integratedNodeId(integratedNodeId(CELL_A, 'c'), 'b'), SLIDE_NODE_ID);
    expect(w.viewer.registry!.getNodeByAddress(expected)).not.toBeNull();
    expect(w.viewer.registry!.getRegisteredOccurrences()).toEqual(['']);
    expect(w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
    teardown();
    w = await bootWorld(originalBytes);
    const decode = vi.spyOn(w.viewer.placements, 'decodeFreshModel');
    await w.store.applyOp(marker);
    await w.viewer.whenSceneReady();
    expect(decode).not.toHaveBeenCalled();
    expect(w.viewer.registry!.getNodeByAddress(expected)).not.toBeNull();
    expect(w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);

  it('round-trips overlapping authored ids, scopes and source lists in separate captured files, with deterministic bytes', async () => {
    const outer = new Group(); outer.name = 'Outer'; setNodeId(outer, 'same-root');
    const inner = new Group(); inner.name = 'Inner'; setNodeId(inner, 'same-root');
    const leaf = new Group(); leaf.name = 'Leaf'; setNodeId(leaf, 'same-leaf'); inner.add(leaf);
    const ownLeaf = leaf.clone(); outer.add(ownLeaf, referenceNode('Inner', 'b', '', false, [0, 0, 0], 'inner'));
    const childScope = { providerId: 'library-projects', sourceId: 'library-B' };
    outer.children[1].userData.realvirtual.AssetReference = { assetId: 'inner', ...childScope };
    const child: IntegrationSource = { tree: inner, key: 'inner', sourceSha256: 'inner-sha', scope: childScope, sources: {}, inner: {} };
    const captured: IntegrationSource = { tree: outer, key: 'outer', sourceSha256: 'outer-sha',
      scope: { providerId: 'library-projects', sourceId: 'library-A' }, sources: {}, inner: { b: child } };
    carryIntegrationSource(captured);
    const one = await serialisePayload(outer); const two = await serialisePayload(outer);
    expect(one.sha256).toBe(two.sha256); expect(new Uint8Array(one.bytes)).toEqual(new Uint8Array(two.bytes));
    const parsed = await parsePayload(one.bytes); const restored = integrationSourceOf(parsed);
    expect(restored.scope).toEqual(captured.scope);
    expect(identityIdOf(restored.tree)).toBe('same-root'); expect(identityIdOf(restored.inner.b.tree)).toBe('same-root');
    const document = new Group(); const p = referenceNode('P', 'p', '', false, [0, 0, 0], 'outer'); document.add(p);
    integrateReferenceNode({ root: document, placement: p, payload: parsed, sourceSha256: 'outer-sha', payloadSha256: one.sha256, integratedAt: '2026-11-25', recursive: true });
    const ids: string[] = []; p.traverse(n => { const id = identityIdOf(n); if (id) ids.push(id); });
    expect(ids).toContain(integratedNodeId('p', 'same-leaf'));
    expect(ids).toContain(integratedNodeId(integratedNodeId('p', 'b'), 'same-leaf'));
    expect(new Set(ids).size).toBe(ids.length);
  }, 300_000);

  it('reports an integrated content root by its own visible refusal code without a marker or a stored payload', async () => {
    const part = makeSignalInner();
    part.userData.realvirtual = { IntegratedReference: { Binding: '{"reference":{"assetId":"original"}}',
      SourceSha256: 'old', PayloadSha256: 'old-payload', IntegratedAt: '2026-11-25', Recursive: false,
      RootMerges: true, IdRule: 1, Baseline: '' } };
    const url = dataUrlOf(await objectToGlb(part));
    const w = await bootWorld(await layoutDocument(url, 1));
    const before = new Set(await listBlobs());
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(/Cell_A.*content root/);
    expect(w.store.document.ops).toHaveLength(0); expect(placedIds(w)).toEqual([CELL_A]);
    expect(new Set(await listBlobs())).toEqual(before);
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'integrated-content-root', severity: 'error' }));
    expect(w.viewer.registry!.auditIdIndex()).toEqual(CLEAN);
  }, 300_000);
});
