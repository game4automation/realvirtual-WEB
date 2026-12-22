// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2624 — the return from a bound editor session is its own base-switch op,
 * `editorReturn` ("Return from editor"), with the plan-2492 mechanism. After the
 * return a save folds only the ops AFTER the marker, so the ops the authored
 * bytes already contain (the scene ops from before the bind and the editor's own
 * ops, recorded at editor-tree paths) are never resolved by path again
 * (contract-node-identity 4 and 12).
 *
 * Real viewer, real SceneStore with planner, the REAL body store (io wrapped only
 * to count); the bake module is wrapped so the registry resolver's `locate` can
 * be watched. The bind/return chain mirrors the Private binder (`bindSceneDocument`
 * / `returnBoundScene`); the productive binder itself is exercised by the Private
 * test `plan-2624-bound-return-admission.test.ts` (9.7).
 *
 * 9.1  save after the return resolves no covered op by path; values by address
 * 9.2  root name ≠ display name ("Save as" documents)
 * 9.3  undo/redo across the return, saved bytes read independently (no reopen)
 * 9.4  autosave + crash recovery + second bind (plan-576 case: no doubled createNode)
 * 9.5  PREBASE_GONE, undo and redo separately: refused, reported, log unchanged
 * 9.6  no editorReturn without a binding (no new bypass)
 * 9.8  drafts with an unknown op kind are set aside, never applied
 * 9.9  the op carries no path and no reference
 * 9.11 Descend/Back and "Save settings into model" refuse while a marker is in the log
 * 9.12 the scene executor routes editorReturn like integrateReference
 *
 * RED on origin/main without the src change (no `editorReturn` kind; saves throw
 * NodeNotFoundError on the editor path).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Group, Object3D } from 'three';

type AnyFns = Record<string, unknown>;
const h = vi.hoisted(() => ({
  located: [] as string[],
  wrapAll: (module: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(module).map(([k, v]) => [k, typeof v === 'function' ? vi.fn(v as (...a: unknown[]) => unknown) : v])),
}));

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async (original) => h.wrapAll(await original<AnyFns>()));
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', async (original) => {
  const module = await original<AnyFns>();
  const make = module.makeRegistryBakeResolver as (...a: unknown[]) => { locate(p: string): unknown };
  return {
    ...module,
    makeRegistryBakeResolver: (...args: unknown[]) => {
      const resolver = make(...args);
      const locate = resolver.locate.bind(resolver);
      resolver.locate = (path: string) => { h.located.push(path); return locate(path); };
      return resolver;
    },
  };
});

import * as io from '../src/core/hmi/scene/rv-scene-glb-io';
import type { RvOp, RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import { describeRvOp, RV_OP_ORIGIN } from '../src/core/ops/rv-unified-ops';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { RV_NODE_ID_KEY } from '../src/core/engine/rv-node-id';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import {
  __clearDraftStoresForTests, listShelvedDocumentDrafts, loadDocumentDraft, saveDocumentDraft,
  unknownOpKinds, listDirtyStack, type RvDraftFrameKey,
} from '../src/core/ops/rv-document-drafts';
import { clearAllProblems, getProblems, getProblemsAnnouncement } from '../src/core/hmi/problems-store';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { EDITOR_RETURN_DESCEND_REFUSAL, recomposeProjection } from '../src/core/ops/rv-document-projection';
import { RvDescendController } from '../src/core/ops/rv-document-recompose';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { decodeDraftDelta, isGlbBytes } from '../src/core/hmi/scene/scene-base-store';
import { EDITOR_RETURN_REDO_GONE, EDITOR_RETURN_UNDO_GONE, PROBLEM_EDITOR_RETURN } from '../src/core/hmi/scene/scene-base-switch';
import { applyForward, applyInverse, applyPrimitiveForward } from '../src/core/hmi/scene/rv-scene-executors';
import { isBaseSwitchOp, materialise, opsAfterBaseSwitch } from '../src/core/hmi/scene/rv-scene-edits';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  bootRealLoaderViewer, findByName, innerDataUrl, jsonNodes, referenceNode, type Booted,
} from './helpers/nested-placement-fixture';

const singleton = vi.hoisted(() => ({ real: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => singleton.real }));

const DOC_ID = 'doc_layout_2624';
const DOC_PATH = 'scenes/Layout.glb';
const DRAFT_SLOT = `draft/${DOC_ID}`;
const CELL_A = 'plc-cell-a';
const CELL_B = 'plc-cell-b';
const EXTRA = 'Extra2624';

let innerUrl = '';
let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
let previousStore: SceneStore | null = null;
let bound: AssetDocument | null = null;
let urlBefore = '';

type Viewer = Booted['h']['viewer'];
interface World { viewer: Viewer; store: SceneStore; planner: LayoutPlannerPlugin }

function nodeById(root: Object3D, id: string): Object3D | null {
  let hit: Object3D | null = null;
  root.traverse((n) => { if (!hit && (n.userData.realvirtual as Record<string, unknown> | undefined)?.[RV_NODE_ID_KEY] === id) hit = n; });
  return hit;
}
/** The Slide inside placement `id` (found by the placement's NodeId, i.e. by address). */
function slideOf(w: World, id: string): Object3D {
  const cell = nodeById(w.viewer.currentModelRoot!, id);
  expect(cell, `placement ${id} is in the tree`).not.toBeNull();
  const slide = findByName(cell!, 'Slide');
  expect(slide, `placement ${id} content is materialised`).not.toBeNull();
  return slide!;
}
const speedOf = (w: World, id: string): unknown =>
  (slideOf(w, id).userData.realvirtual as { Drive?: { TargetSpeed?: unknown } }).Drive?.TargetSpeed;
const pathOf = (w: World, n: Object3D): string => w.viewer.registry!.getPathForNode(n)!;
function namesInTree(w: World): string[] {
  const names: string[] = [];
  w.viewer.currentModelRoot!.traverse((n) => names.push(n.name));
  return names;
}

let opSeq = 0;
const sceneSpeed = (path: string, value: number, prev: number): RvScenePrimitiveOp =>
  ({ id: `op_2624_${++opSeq}`, ts: Date.now(), schemaV: 1, kind: 'setField', nodePath: path, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev }) as unknown as RvScenePrimitiveOp;
const editorSpeed = (path: string, value: number, prev: number): RvOp =>
  ({ ...assetOpHeader(), kind: 'setField', nodePath: path, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev }) as unknown as RvOp;

function overridesOf(bytes: Uint8Array, id: string): unknown {
  const node = jsonNodes(bytes).find((n) => (n.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.[RV_NODE_ID_KEY] === id);
  return node ? (node.extras as { realvirtual: Record<string, unknown> }).realvirtual.AssetOverrides : undefined;
}
const savedBytes = (): Uint8Array => project!.files.get(DOC_PATH)!;
const speedInFile = (bytes: Uint8Array, id: string, value: number) =>
  expect(overridesOf(bytes, id), `${id} in the saved bytes`).toMatchObject({ byAddress: { '#nid-slide': { Drive: { TargetSpeed: value } } } });

async function layoutBytes(rootName = 'Layout'): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = rootName;
  root.add(referenceNode('Cell_A', CELL_A, innerUrl, true, [10, 0, 0], 'cat:cell'));
  root.add(referenceNode('Cell_B', CELL_B, innerUrl, true, [20, 0, 0], 'cat:cell'));
  return objectToGlb(root);
}

async function boot(fileBytes: ArrayBuffer | Uint8Array, docName = 'Layout'): Promise<World> {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
  const planner = new LayoutPlannerPlugin();
  viewer.use(planner);
  const copy = new Uint8Array(fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes));
  project = installFakeDocumentProject({
    documents: [{ id: DOC_ID, path: DOC_PATH, name: docName, section: 'scenes' } as never],
    files: { [DOC_PATH]: copy.slice() },
  });
  const s = new SceneStore(viewer);
  store = s;
  previousStore = getSceneStore();
  setSceneStore(s);
  singleton.real = s;
  await s.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  return { viewer, store: s, planner };
}

/** The tab closes: viewer, store and project go, the browser's storage stays. */
function teardown(): void {
  bound?.dispose(); bound = null;
  singleton.real = null;
  store?.dispose(); store = null;
  if (previousStore) setSceneStore(previousStore);
  previousStore = null;
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
}

/** Bind into the editor exactly as `bindSceneDocument`; returns the way back (`returnBoundScene`). */
async function bind(w: World, label = 'Layout') {
  const s = w.store;
  const viewer = w.viewer;
  // The base-switch module is loaded by the bind (the admission needs it).
  await s.baseSwitch();
  const handover = s.beginProjectionHandover();
  expect(handover, 'the store hands its document over').not.toBeNull();
  await s.baseSwitch();
  const doc = new AssetDocument(viewer, { id: `asset_2624_${++opSeq}`, name: label, base: handover!.base, adopt: handover!.document });
  bound = doc;
  const loadProjection = async (): Promise<void> => {
    const bytes = await handover!.bakeBytes();
    if (!bytes) throw new Error('no bake');
    const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'model/gltf-binary' }));
    try {
      const joined = await loadAuthoringModel(viewer as never, url, { preserveDocumentOpen: true, identity: { label }, keepBaked: true });
      expect(joined.ok, 'the authoring load joined its placements').toBe(true);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  doc.setReprojectTree(async () => { await loadProjection(); return {}; });
  const exportAuthored = (): Promise<ArrayBuffer> =>
    exportAssetGlb(viewer.currentModelRoot!, label, undefined, undefined, { registry: viewer.registry ?? null });
  handover!.setAuthoredSource(exportAuthored);
  const projected = await recomposeProjection({ doc: handover!.document, projection: 'asset', reload: loadProjection, label });
  expect(projected.status).toBe('ok');
  await viewer.whenSceneReady();

  const handBack = async (): Promise<void> => {
    // Like the binder: record the return (confirmed) BEFORE the release. A build
    // without `returnAuthored` hands the bytes to the release (the red proof then
    // shows the NodeNotFoundError, not a missing method).
    const authored = await exportAuthored();
    const handover2 = handover as typeof handover & { returnAuthored?: (b: ArrayBuffer) => Promise<string | null> };
    if (handover2!.returnAuthored) expect(await handover2!.returnAuthored(authored), 'the scene records the return').toBeNull();
    doc.dispose();
    bound = null;
    if (handover2!.returnAuthored) handover!.release(); else handover!.release({ authoredBytes: authored });
    const back = await recomposeProjection({
      doc: handover!.document, projection: 'scene', replay: 'none', label,
      reload: () => s.reprojectFromBaseBytes(),
    });
    expect(back.status).toBe('ok');
    expect(s.document.mode).toBe('scene');
    await viewer.whenSceneReady();
    const sw = await s.baseSwitch();
    await sw.bases.settled();
  };
  return { document: handover!.document, handover: handover!, handBack };
}

/** An editor-side edit of the Slide inside placement `id`, at the editor tree's path. */
async function editInEditor(w: World, document: { applyOp(op: RvOp): Promise<void> }, id: string, value: number): Promise<string> {
  const slide = slideOf(w, id);
  const path = pathOf(w, slide);
  const prev = speedOf(w, id) as number;
  await document.applyOp(editorSpeed(path, value, prev));
  expect(speedOf(w, id), 'the editor edit is live').toBe(value);
  return path;
}

async function undo(w: World): Promise<void> { await w.store.undo(); await w.viewer.whenSceneReady(); await (await w.store.baseSwitch()).bases.settled(); }
async function redo(w: World): Promise<void> { await w.store.redo(); await w.viewer.whenSceneReady(); await (await w.store.baseSwitch()).bases.settled(); }
const isReturnMarker = (op: RvOp | undefined): boolean => op?.kind === 'editorReturn';
const lastOp = (w: World): RvOp | undefined => w.store.document.ops[w.store.document.ops.length - 1];
const errorProblems = () => getProblems().filter((p) => p.severity === 'error').map((p) => `${p.code}: ${p.title}`);
const returnProblems = () => getProblems().filter((p) => p.code === PROBLEM_EDITOR_RETURN);
async function dropMarkerBytes(w: World, markerId: string): Promise<void> {
  const sw = await w.store.baseSwitch();
  sw.held.delete(markerId);
  sw.bases.drop(markerId);
  await sw.bases.settled();
  expect(sw.has(markerId), 'the bytes are gone').toBe(false);
}

beforeEach(async () => {
  urlBefore = window.location.href;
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
  await __clearDraftStoresForTests();
  h.located.length = 0;
  if (!innerUrl) innerUrl = await innerDataUrl();
});

afterEach(async () => {
  teardown();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  clearSceneSyncNotices();
  localStorage.clear();
  await clearAllBlobs();
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('plan-2624 — the return from the editor is the base-switch op editorReturn', { timeout: 300_000 }, () => {
  it('9.1 save after the return resolves no covered op by path; the values are at the right nodes after reopening', async () => {
    const w = await boot(await layoutBytes());
    const prebindPath = pathOf(w, slideOf(w, CELL_A));
    await w.store.applyOp(sceneSpeed(prebindPath, 500, 200));
    const { document, handBack } = await bind(w);
    const editorPath = await editInEditor(w, document, CELL_B, 900);
    await handBack();

    const ops = w.store.document.ops;
    expect(isReturnMarker(ops[ops.length - 1]), 'the return is the last entry of the log').toBe(true);
    expect(ops.filter(isReturnMarker), 'exactly one marker').toHaveLength(1);
    expect(describeRvOp(ops[ops.length - 1])).toBe('Return from editor');
    expect(w.store.getSnapshot().undoLabel).toMatch(/Return from editor/);
    // The editor op stays its own entry before the marker (A1).
    expect(ops[ops.length - 2]?.kind).toBe('setField');
    expect(speedOf(w, CELL_A)).toBe(500);
    expect(speedOf(w, CELL_B)).toBe(900);

    // A scene edit after the return IS baked by path (the normal road).
    const after = pathOf(w, slideOf(w, CELL_A));
    await w.store.applyOp(sceneSpeed(after, 550, 500));
    h.located.length = 0;
    expect(await w.store.save()).toBe('saved');
    expect(h.located, 'no pre-bind op resolved by path').not.toContain(prebindPath);
    expect(h.located, 'no editor op resolved by path').not.toContain(editorPath);
    expect(h.located, 'the op after the marker is resolved').toContain(after);

    speedInFile(savedBytes(), CELL_B, 900);
    speedInFile(savedBytes(), CELL_A, 550);
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
    // By address (node-identity 1): the placement NodeId finds the node.
    expect(speedOf(w, CELL_A)).toBe(550);
    expect(speedOf(w, CELL_B)).toBe(900);
    expect(errorProblems()).toEqual([]);
  });

  it('9.2 a file whose root name differs from the display name saves after the return', async () => {
    const w = await boot(await layoutBytes('OldRoot'), 'Layout');
    const { document, handBack } = await bind(w, 'Layout');
    const editorPath = await editInEditor(w, document, CELL_B, 900);
    await handBack();
    h.located.length = 0;
    expect(await w.store.save()).toBe('saved');
    expect(h.located).not.toContain(editorPath);
    speedInFile(savedBytes(), CELL_B, 900);
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
    expect(speedOf(w, CELL_B)).toBe(900);
    expect(errorProblems()).toEqual([]);
  });

  it('9.3 undo/redo across the return: one entry; saved bytes read independently after undo and after redo', async () => {
    const w = await boot(await layoutBytes());
    await w.store.applyOp(sceneSpeed(pathOf(w, slideOf(w, CELL_A)), 500, 200));
    const { document, handBack } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    await handBack();
    const afterPath = pathOf(w, slideOf(w, CELL_A));
    await w.store.applyOp(sceneSpeed(afterPath, 600, 500));
    const logLength = w.store.document.ops.length;
    expect(w.store.document.ops.filter((op) => describeRvOp(op) === 'Return from editor')).toHaveLength(1);

    // Undo the scene op after the marker, then the marker itself.
    await undo(w);
    expect(speedOf(w, CELL_A)).toBe(500);
    await undo(w);
    expect(w.store.document.ops.length, 'the marker left the log').toBe(logLength - 2);
    expect(w.store.document.redoBranch().some(isReturnMarker)).toBe(true);
    // Saved: the previous base plus the remaining ops (the pre-bind scene op and the
    // editor op before the marker). Read from the file, not by reopening (keeps redo).
    expect(await w.store.save()).toBe('saved');
    speedInFile(savedBytes(), CELL_A, 500);
    speedInFile(savedBytes(), CELL_B, 900);
    expect(w.store.document.redoBranch().some(isReturnMarker), 'the save keeps the redo branch').toBe(true);

    // Redo the marker and the scene op.
    await redo(w);
    expect(isReturnMarker(lastOp(w))).toBe(true);
    await redo(w);
    expect(w.store.document.ops.length).toBe(logLength);
    expect(speedOf(w, CELL_A)).toBe(600);
    expect(await w.store.save()).toBe('saved');
    speedInFile(savedBytes(), CELL_A, 600);
    speedInFile(savedBytes(), CELL_B, 900);
    expect(errorProblems().filter((p) => /NodeNotFound/.test(p))).toEqual([]);
    expect(errorProblems()).toEqual([]);
  });

  it('9.4 autosave stands on the marker; recovery restores it; bind → edit → return twice → save (no _1, no doubled createNode)', async () => {
    const docBytes = await layoutBytes();
    let w = await boot(docBytes);
    await w.store.applyOp(sceneSpeed(pathOf(w, slideOf(w, CELL_A)), 500, 200));
    let first = await bind(w);
    await editInEditor(w, first.document, CELL_B, 900);
    await first.handBack();
    const marker = lastOp(w)!;
    expect(isReturnMarker(marker)).toBe(true);
    await w.store.flushAutosave();
    await (await w.store.baseSwitch()).bases.settled();
    const draft = (await io.readSceneGlbBody(DRAFT_SLOT))?.glb ?? null;
    expect(draft, 'a draft exists').not.toBeNull();
    expect(isGlbBytes(draft!), 'the draft is a delta record, not a baked body').toBe(false);
    const record = decodeDraftDelta(draft!)!;
    expect(record.base.markerOpId, 'the draft stands on the editor-return marker').toBe(marker.id);
    expect(record.draft.ops).toEqual([]);

    // The tab dies; the draft brings the state back, dirty.
    teardown();
    w = await boot(docBytes);
    expect(w.store.getSnapshot().dirty).toBe(true);
    expect(speedOf(w, CELL_A)).toBe(500);
    expect(speedOf(w, CELL_B)).toBe(900);
    // 9.5 (recovery part): undo never goes beyond the restored base.
    const restoredLog = w.store.document.ops.length;
    await undo(w).catch(() => { /* nothing to undo */ });
    expect(w.store.document.ops.length).toBe(restoredLog);
    expect(speedOf(w, CELL_A)).toBe(500);
    expect(speedOf(w, CELL_B)).toBe(900);

    // Bind twice in the recovered session. The first editor session creates a node.
    first = await bind(w);
    const rootPath = pathOf(w, w.viewer.currentModelRoot!);
    await first.document.applyOp({
      ...assetOpHeader(), kind: 'createNode', nodePath: `${rootPath}/${EXTRA}`,
      transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
    } as unknown as RvOp);
    await editInEditor(w, first.document, CELL_A, 700);
    await first.handBack();
    const second = await bind(w);
    expect(speedOf(w, CELL_A), 'the second bind shows the first return').toBe(700);
    expect(namesInTree(w).filter((n) => n === EXTRA), 'the created node exists once in the second bind').toHaveLength(1);
    expect(namesInTree(w).some((n) => n.startsWith(`${EXTRA}_`)), 'no doubled createNode').toBe(false);
    const editor2 = await editInEditor(w, second.document, CELL_B, 950);
    await second.handBack();
    expect(w.store.document.ops.filter(isReturnMarker)).toHaveLength(2);
    expect(speedOf(w, CELL_A)).toBe(700);
    expect(speedOf(w, CELL_B)).toBe(950);
    h.located.length = 0;
    expect(await w.store.save()).toBe('saved');
    expect(h.located).not.toContain(editor2);
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
    expect(speedOf(w, CELL_A)).toBe(700);
    expect(speedOf(w, CELL_B)).toBe(950);
    expect(namesInTree(w).filter((n) => n === EXTRA)).toHaveLength(1);
    expect(namesInTree(w).some((n) => /_1$/.test(n) && n.startsWith('Cell_')), 'no _1 placement').toBe(false);
    expect(errorProblems()).toEqual([]);
  });

  it('9.5 (i) undo refused when the base before the second marker is gone: reported, log and view unchanged', async () => {
    const w = await boot(await layoutBytes());
    const one = await bind(w);
    await editInEditor(w, one.document, CELL_A, 700);
    await one.handBack();
    const firstMarker = lastOp(w)!;
    const two = await bind(w);
    await editInEditor(w, two.document, CELL_B, 950);
    await two.handBack();
    expect(w.store.document.ops.filter(isReturnMarker)).toHaveLength(2);
    await dropMarkerBytes(w, firstMarker.id);
    clearAllProblems();
    const log = w.store.document.ops.map((op) => op.id);

    await undo(w).catch(() => { /* a refusal may also reject */ });
    expect(w.store.document.ops.map((op) => op.id), 'log unchanged').toEqual(log);
    expect(w.store.document.redoBranch()).toHaveLength(0);
    expect(speedOf(w, CELL_A)).toBe(700);
    expect(speedOf(w, CELL_B)).toBe(950);
    const problems = returnProblems();
    expect(problems.map((p) => p.detail)).toContain(EDITOR_RETURN_UNDO_GONE);
    expect(getProblemsAnnouncement()?.code, 'the toast').toBe(PROBLEM_EDITOR_RETURN);
    expect(getProblemsAnnouncement()?.message).toContain(EDITOR_RETURN_UNDO_GONE);
  });

  it('9.5 (ii) redo refused when the returned bytes are gone: reported, log and view unchanged', async () => {
    const w = await boot(await layoutBytes());
    const one = await bind(w);
    await editInEditor(w, one.document, CELL_B, 900);
    await one.handBack();
    const marker = lastOp(w)!;
    await undo(w);
    expect(w.store.document.ops.some(isReturnMarker), 'undo took the marker out').toBe(false);
    await dropMarkerBytes(w, marker.id);
    clearAllProblems();
    const log = w.store.document.ops.map((op) => op.id);
    const speedA = speedOf(w, CELL_A);
    const speedB = speedOf(w, CELL_B);

    await redo(w).catch(() => { /* a refusal may also reject */ });
    expect(w.store.document.ops.map((op) => op.id), 'log unchanged').toEqual(log);
    expect(w.store.document.redoBranch().some((op) => op.id === marker.id), 'the marker stays in the redo branch').toBe(true);
    expect(speedOf(w, CELL_A)).toBe(speedA);
    expect(speedOf(w, CELL_B)).toBe(speedB);
    expect(returnProblems().map((p) => p.detail)).toContain(EDITOR_RETURN_REDO_GONE);
    expect(getProblemsAnnouncement()?.message).toContain(EDITOR_RETURN_REDO_GONE);
  });

  it('9.6 no editorReturn without a binding: every direct way is refused and swaps no base', async () => {
    const w = await boot(await layoutBytes());
    const sw = await w.store.baseSwitch();
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const log = (): string[] => w.store.document.ops.map((op) => op.id);
    const before = log();
    const statsBefore = sw.stats();

    // (a) the store's release without a handover
    w.store.endProjectionHandover({ authoredBytes: authored });
    // (b) the recorder without the release that arms it
    await expect(sw.recordEditorReturn(authored)).rejects.toThrow(/only recorded when a bound editor/);
    // (c) a raw op through the document: no bytes stand behind it
    await expect(w.store.document.applyOp({ id: 'op_2624_raw', ts: Date.now(), schemaV: 1, kind: 'editorReturn' } as RvOp)).rejects.toThrow();
    await sw.bases.settled();
    expect(log(), 'no marker in the log').toEqual(before);
    expect(w.store.document.ops.some(isReturnMarker)).toBe(false);
    expect(sw.stats(), 'no base swap: no marker bytes held or stored').toEqual(statsBefore);
    expect(w.store.projectionSuspended).toBe(false);
  });

  it('9.6/A7 the admission refuses while a transaction is open; the binding stays; it admits once it is closed', async () => {
    const w = await boot(await layoutBytes());
    const { document, handover, handBack } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const token = w.store.document.beginTransaction('2624 open edit');
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    expect(await handover.returnAuthored!(authored)).toMatch(/in progress/);
    expect(w.store.projectionSuspended, 'still bound').toBe(true);
    expect(w.store.document.ops.some(isReturnMarker), 'nothing recorded').toBe(false);
    await w.store.document.endTransaction(token);
    await handBack();
    expect(isReturnMarker(lastOp(w))).toBe(true);
  });

  it('9.6/A7 the admission also refuses while a finished transaction still waits for its commit (transactionOpen)', async () => {
    const w = await boot(await layoutBytes());
    const { document } = await bind(w);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const sw = await w.store.baseSwitch() as unknown as { returnAuthored(b: ArrayBuffer, c: () => boolean): Promise<string | null> };
    const doc = w.store.document;
    const slide = slideOf(w, CELL_B);
    const token = doc.beginTransaction('2624 commit pending');
    const inside = document.applyOp(editorSpeed(pathOf(w, slide), 900, speedOf(w, CELL_B) as number));
    const ending = doc.endTransaction(token);
    // Ended, not committed yet: an op recorded now would be folded into that transaction.
    expect(doc.inTransaction).toBe(false);
    expect(doc.transactionOpen).toBe(true);
    expect(await sw.returnAuthored(authored, () => true)).toMatch(/in progress/);
    await Promise.all([inside, ending]);
    expect(doc.ops.some(isReturnMarker), 'nothing recorded').toBe(false);
    expect(w.store.projectionSuspended).toBe(true);
    expect(await sw.returnAuthored(authored, () => true), 'admitted once the commit is through').toBeNull();
    expect(isReturnMarker(lastOp(w))).toBe(true);
  });

  // plan-2596 A8: the marker is attributed when it is QUEUED, so it is never folded into a
  // transaction that opened (or a ticket that was admitted) before its slot ran. Its own
  // executor (2624) still refuses while any transaction is open or queued: the return is
  // then refused BY NAME, nothing is recorded or buried, the binding holds, and the next
  // return after the transactions settled is recorded as a top-level entry.
  it('2596 A8 a return marker queued before a transaction opens is never buried; refused by name while a ticket waits, recorded after', async () => {
    const w = await boot(await layoutBytes());
    await bind(w);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const sw = await w.store.baseSwitch() as unknown as { returnAuthored(b: ArrayBuffer, c: () => boolean): Promise<string | null> };
    const doc = w.store.document;
    const opsBefore = doc.ops.length;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const blocked = doc.runExclusive(() => gate);
    // Admission passes (no transaction yet) and the marker is queued behind the block.
    const returning = sw.returnAuthored(authored, () => true);
    // Now a transaction opens and ends (settling), and a second one waits for its turn.
    const token = doc.beginTransaction('2596 T');
    const ending = doc.endTransaction(token);
    const waiting = doc.withTransaction('2596 U', async () => {});
    release();
    await blocked;
    expect(await returning, 'refused by name while a transaction is open').toMatch(/cannot be part of a transaction/);
    await Promise.all([ending, waiting]);
    const buried = (): boolean => doc.ops.some((o) => o.kind === 'composite' && o.ops.some((c) => (c as RvOp).kind === 'editorReturn'));
    expect(doc.ops.slice(opsBefore), 'nothing recorded').toEqual([]);
    expect(buried()).toBe(false);
    expect(doc.transactionOpen).toBe(false);
    expect(w.store.projectionSuspended, 'the binding holds').toBe(true);
    expect(await sw.returnAuthored(authored, () => true), 'recorded once nothing is open').toBeNull();
    expect(isReturnMarker(lastOp(w))).toBe(true);
    expect(buried()).toBe(false);
  });

  it('P1b B2 a document that refuses ops (canApply) records nothing and the return is refused, reported, bytes kept by the binder', async () => {
    const w = await boot(await layoutBytes());
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const doc = w.store.document as unknown as { _canApply?: () => boolean };
    const canApply = doc._canApply;
    doc._canApply = () => false;
    const refusal = await handover.returnAuthored!(authored);
    doc._canApply = canApply;
    expect(refusal, 'not recorded = refused').toMatch(/did not record/);
    expect(w.store.document.ops.some(isReturnMarker)).toBe(false);
    expect(w.store.projectionSuspended, 'the binding holds').toBe(true);
    expect((await w.store.baseSwitch()).stats().held, 'no orphan bytes').toBe(0);
    // The same through the release with bytes (the path a pre-P1b binder used): reported, never silent.
    clearAllProblems();
    doc._canApply = () => false;
    handover.release({ authoredBytes: authored });
    await w.store.document.runExclusive(async () => {});
    doc._canApply = canApply;
    await vi.waitFor(() => expect(returnProblems().map((p) => p.title)).toContain('Return from editor failed'));
  });

  it('P1b H3 a delta draft with an unknown op kind is set aside whole; its base entry survives the sweep', async () => {
    const w = await boot(await layoutBytes());
    const one = await bind(w);
    await editInEditor(w, one.document, CELL_B, 900);
    await one.handBack();
    await w.store.applyOp(sceneSpeed(pathOf(w, slideOf(w, CELL_A)), 550, 200));
    await w.store.flushAutosave();
    await (await w.store.baseSwitch()).bases.settled();
    const body = (await io.readSceneGlbBody(DRAFT_SLOT))!;
    const record = decodeDraftDelta(body.glb)!;
    expect(record.draft.ops.length).toBeGreaterThan(0);
    record.draft.ops.push({ id: 'op_future', ts: 1, schemaV: 1, kind: 'futureKind2700' } as unknown as RvOp);
    const { encodeDraftDelta, resumeDraftDelta, sweepOrphanBases } = await import('../src/core/hmi/scene/scene-base-store');
    // R6: the CHANGED record is really stored in the draft slot, and its revision is used.
    const { writeSceneGlb, listSceneGlbSlots } = await import('../src/core/storage/rv-scene-glb-store');
    const changed = encodeDraftDelta(record);
    const revision = await writeSceneGlb(DRAFT_SLOT, changed, {});
    const ioNow = io as unknown as Parameters<typeof sweepOrphanBases>[0];
    const stored = (await io.readSceneGlbBody(DRAFT_SLOT))!;
    expect(stored.revision).toBe(revision);
    const resumed = await resumeDraftDelta({ io: ioNow, slot: DRAFT_SLOT, setAsideKey: DOC_ID, name: 'Layout', body: stored });
    expect(resumed, 'never applied in part').toBeNull();
    expect(getProblems().some((p) => /edit kinds this version does not know/.test(p.detail ?? ''))).toBe(true);
    await sweepOrphanBases(ioNow, DRAFT_SLOT, null);
    expect(await io.readSceneGlbBody(record.base.slot), 'the base entry stays with the set-aside draft').not.toBeNull();
    // The set-aside content is read back independently: the whole record, the unknown op included.
    const aside = listSceneGlbSlots((io as unknown as { setAsideSlotPrefix(k: string): string }).setAsideSlotPrefix(DOC_ID));
    expect(aside).toHaveLength(1);
    const kept = decodeDraftDelta((await io.readSceneGlbBody(aside[0]))!.glb)!;
    expect(kept.draft.ops.map((op) => op.kind)).toEqual(record.draft.ops.map((op) => op.kind));
    expect(kept.draft.ops.some((op) => (op.kind as string) === 'futureKind2700')).toBe(true);
    expect(kept.base.slot).toBe(record.base.slot);
  });

  it('P1c R1 the document is checked again inside the queue: changed there = no marker, refused', async () => {
    const w = await boot(await layoutBytes());
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const sw = await w.store.baseSwitch();
    // Current at the admission, another document by the time the queue slot runs.
    let asked = 0;
    const refusal = await (sw as unknown as { returnAuthored(b: ArrayBuffer, c: () => boolean): Promise<string | null> })
      .returnAuthored(authored, () => asked++ === 0);
    expect(refusal, 'refused').not.toBeNull();
    expect(asked, 'asked again inside the queue').toBeGreaterThan(1);
    expect(w.store.document.ops.some(isReturnMarker), 'no marker for the other document').toBe(false);
    expect(sw.stats().held, 'no bytes adopted').toBe(0);
    expect(w.store.projectionSuspended, 'not released').toBe(true);
    // The handover's own check names the bound document: a changed generation is refused too.
    expect(handover).toBeTruthy();
  });

  /** Bind, edit B to 900 in the editor, export — and leave the editor without a guard while the document refuses ops. */
  async function failedGuardFreeReturn(w: World): Promise<{ restore(): void; authored: ArrayBuffer }> {
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const doc = w.store.document as unknown as { _canApply?: () => boolean };
    const canApply = doc._canApply;
    doc._canApply = () => false;
    // The editor is gone (boot, lock, programmatic mode switch): only the release with the bytes is left.
    bound?.dispose(); bound = null;
    clearAllProblems();
    handover.release({ authoredBytes: authored });
    await w.store.document.runExclusive(async () => {});
    await vi.waitFor(() => expect(returnProblems().map((p) => p.title)).toContain('Return from editor failed'));
    return { restore: () => { doc._canApply = canApply; }, authored };
  }

  it('P1c R2 a return the scene cannot take stays pending: no binding given up, locked and reported; the next save gives it back and writes the kept work', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    const log = w.store.document.ops.map((op) => op.id);
    const fileBefore = savedBytes().slice();

    // B1: nothing is let go before the recording is confirmed.
    expect(w.store.projectionSuspended, 'the scene has not taken the document back').toBe(true);
    expect(w.store.document.ops.some(isReturnMarker)).toBe(false);
    expect(w.store.replaceLockOwner?.kind, 'the document is locked for the pending return').toBe('editor-return');
    expect(returnProblems().some((p) => p.severity === 'error'), 'the user is told').toBe(true);
    // No second editor on a separately loaded tree: the handover is refused while it is pending.
    expect(w.store.beginProjectionHandover()).toBeNull();
    // Nor a replace from outside: its reload would meet the lock after the file was written.
    expect(await w.store.tryLockForReplace(), 'no replace over a pending return').toBeNull();

    // Locked until it succeeds: edit, save and load are refused, each retries first.
    await expect(w.store.applyOp(sceneSpeed('Layout/Cell_A', 1, 0))).rejects.toThrow(/return from the editor/i);
    await expect(w.store.save()).rejects.toThrow(/return from the editor/i);
    await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow(/return from the editor/i);
    expect(w.store.document.ops.map((op) => op.id), 'log unchanged').toEqual(log);
    expect(savedBytes(), 'nothing written').toEqual(fileBefore);
    expect(w.store.projectionSuspended).toBe(true);

    // The cause is gone: the next save gives the editor's work to the scene and saves it.
    failed.restore();
    expect(await w.store.save()).toBe('saved');
    expect(isReturnMarker(lastOp(w)), 'recorded as "Return from editor"').toBe(true);
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.replaceLockOwner).toBeNull();
    expect(returnProblems().filter((p) => p.title === 'Return from editor failed'), 'the message is withdrawn').toEqual([]);
    speedInFile(savedBytes(), CELL_B, 900);
    expect(speedOf(w, CELL_B), 'the scene shows the returned work').toBe(900);
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
    expect(speedOf(w, CELL_B)).toBe(900);
    expect(errorProblems()).toEqual([]);
  });

  it('P1c R2 the next load gives a pending return back first: the work is in the draft the load resumes', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    expect(w.store.projectionSuspended).toBe(true);
    failed.restore();
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.replaceLockOwner).toBeNull();
    expect(w.store.getSnapshot().dirty, 'the returned work is unsaved work of the reopened document').toBe(true);
    expect(speedOf(w, CELL_B), 'not the file\'s state').toBe(900);
    expect(await w.store.save()).toBe('saved');
    speedInFile(savedBytes(), CELL_B, 900);
  });

  it('P1c R3 a save that holds the queue while the return is released ends (it never waits for the marker queued behind it) and writes the editor\'s work', async () => {
    const w = await boot(await layoutBytes());
    await w.store.applyOp(sceneSpeed(pathOf(w, slideOf(w, CELL_A)), 500, 200));
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    bound?.dispose(); bound = null;
    // The interleaving, made deterministic: the release arrives while the save is in
    // its queue slot, right before it bakes — the marker queues BEHIND the save.
    const s = w.store as unknown as { adoptDocumentRename(): unknown };
    const adopt = s.adoptDocumentRename.bind(w.store);
    let released = false;
    s.adoptDocumentRename = () => {
      if (!released) { released = true; handover.release({ authoredBytes: authored }); }
      return adopt();
    };
    const hangs = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the save waits for the marker queued behind it')), 20_000));
    expect(await Promise.race([w.store.save(), hangs])).toBe('saved');
    expect(released, 'the release happened inside the save').toBe(true);
    speedInFile(savedBytes(), CELL_B, 900);
    speedInFile(savedBytes(), CELL_A, 500);
    await w.store.document.runExclusive(async () => {});
    expect(isReturnMarker(lastOp(w)), 'the marker landed after the save').toBe(true);
    expect(w.store.projectionSuspended).toBe(false);
  });

  it('P1c-1 the bound document is checked up to the recording: a change while the marker is being applied leaves no marker', async () => {
    const w = await boot(await layoutBytes());
    const { document } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    const sw = await w.store.baseSwitch();
    const call = (isCurrent: () => boolean): Promise<string | null> =>
      (sw as unknown as { returnAuthored(b: ArrayBuffer, c: () => boolean): Promise<string | null> }).returnAuthored(authored, isCurrent);
    const inner = sw as unknown as { bytesOf(id: string): Promise<ArrayBuffer | null>; adopt(id: string, b: ArrayBuffer): void };

    // (a) The document changes while the executor waits for the marker's bytes —
    // after the last check of the queue slot.
    let current = true;
    const bytesOf = inner.bytesOf.bind(sw);
    inner.bytesOf = async (id) => { const bytes = await bytesOf(id); current = false; return bytes; };
    expect(await call(() => current), 'refused').not.toBeNull();
    inner.bytesOf = bytesOf;
    await sw.bases.settled();
    expect(w.store.document.ops.some(isReturnMarker), 'no marker for another document').toBe(false);
    expect(sw.stats().held, 'no bytes adopted').toBe(0);

    // (b) It changes between the executor's last step and the recording itself.
    current = true;
    const adopt = inner.adopt.bind(sw);
    inner.adopt = (id, bytes) => { adopt(id, bytes); current = false; };
    expect(await call(() => current), 'refused at the recording').not.toBeNull();
    inner.adopt = adopt;
    await sw.bases.settled();
    expect(w.store.document.ops.some(isReturnMarker), 'not recorded').toBe(false);
    expect(sw.stats().held, 'the adopted bytes are let go again').toBe(0);
    expect(w.store.projectionSuspended, 'the binding holds').toBe(true);
  });

  it('P1c-3 a retry whose reload fails stays pending and locked; the next attempt finishes it without a second marker', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    failed.restore();
    const s = w.store as unknown as { reprojectFromBaseBytes(...a: unknown[]): Promise<void> };
    const reproject = s.reprojectFromBaseBytes.bind(w.store);
    s.reprojectFromBaseBytes = async () => { throw new Error('the reload failed (test)'); };
    await expect(w.store.save()).rejects.toThrow(/the reload failed/);
    s.reprojectFromBaseBytes = reproject;
    expect(w.store.document.ops.filter(isReturnMarker), 'the marker is recorded').toHaveLength(1);
    expect(w.store.replaceLockOwner?.kind, 'still locked: the scene does not show the returned work yet').toBe('editor-return');
    await expect(w.store.applyOp(sceneSpeed('Layout/Cell_A', 1, 0))).rejects.toThrow(/return from the editor/i);

    expect(await w.store.save()).toBe('saved');
    expect(w.store.document.ops.filter(isReturnMarker), 'no second marker').toHaveLength(1);
    expect(w.store.replaceLockOwner).toBeNull();
    speedInFile(savedBytes(), CELL_B, 900);
    expect(speedOf(w, CELL_B)).toBe(900);
  });

  it('P1c-3 a load does not replace the document while the returned work could not be written to its draft', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    failed.restore();
    const write = vi.mocked(io.writeSceneGlbBody);
    const real = write.getMockImplementation()!;
    let failWrites = true;
    write.mockImplementation((async (...args: Parameters<typeof real>) => {
      if (failWrites) throw new Error('the draft store is full (test)');
      return real(...args);
    }) as typeof real);
    try {
      await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow(/draft/i);
      expect(w.store.document.ops.filter(isReturnMarker), 'the marker is recorded').toHaveLength(1);
      expect(speedOf(w, CELL_B), 'the document was not replaced: it shows the returned work').toBe(900);
      // R2-3: a save that fails does not end the protection - the next load is still refused.
      const s = w.store as unknown as { _save(): Promise<unknown> };
      const save = s._save.bind(w.store);
      s._save = async () => { throw new Error('the save failed (test)'); };
      await expect(w.store.save()).rejects.toThrow(/the save failed/);
      s._save = save;
      await expect(w.store.openDocument(DOC_ID, { updateUrl: false }), 'still not replaced').rejects.toThrow(/draft/i);
      expect(speedOf(w, CELL_B)).toBe(900);
      failWrites = false;
      await w.store.openDocument(DOC_ID, { updateUrl: false });
      await w.viewer.whenSceneReady();
      expect(w.store.replaceLockOwner).toBeNull();
      expect(w.store.getSnapshot().dirty).toBe(true);
      expect(speedOf(w, CELL_B)).toBe(900);
    } finally {
      failWrites = false;
      write.mockImplementation(real);
    }
  });

  it('R3-2 an edit that coalesces into the last op while the draft is being written is in the draft the load resumes', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    failed.restore();
    const write = vi.mocked(io.writeSceneGlbBody);
    const real = write.getMockImplementation()!;
    let mode: 'fail' | 'coalesce' | 'pass' = 'fail';
    let pathA = '';
    let during: { length: number; lastId: string } | null = null;
    write.mockImplementation((async (...args: Parameters<typeof real>) => {
      if (mode === 'fail') throw new Error('the draft store is full (test)');
      if (mode === 'coalesce' && (args[0] as { sceneId?: string }).sceneId === DRAFT_SLOT) {
        // The bytes of this write are made; the user keeps dragging the same value meanwhile.
        mode = 'pass';
        await w.store.applyOp(sceneSpeed(pathA, 620, 610));
        during = { length: w.store.document.ops.length, lastId: lastOp(w)!.id };
      }
      return real(...args);
    }) as typeof real);
    try {
      // The return is recorded and shown, its draft is not written: edits are open again.
      await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow(/draft/i);
      pathA = pathOf(w, slideOf(w, CELL_A));
      await w.store.applyOp(sceneSpeed(pathA, 610, speedOf(w, CELL_A) as number));
      const length = w.store.document.ops.length;
      const lastId = lastOp(w)!.id;
      mode = 'coalesce';
      await w.store.openDocument(DOC_ID, { updateUrl: false });
      await w.viewer.whenSceneReady();
      expect(mode, 'the edit arrived during the draft write').toBe('pass');
      expect(w.store.getSnapshot().dirty).toBe(true);
      expect(speedOf(w, CELL_B)).toBe(900);
      expect(speedOf(w, CELL_A), 'the value of the coalesced edit, not the one the first write held').toBe(620);
      // F-2: it WAS a coalesce - the same number of ops and the same last op id as before the edit.
      expect(during, 'same op count and same last op id').toEqual({ length, lastId });
    } finally {
      mode = 'pass';
      write.mockImplementation(real);
    }
  });

  it('F-1 a draft slot another tab wrote meanwhile is no proof: the load is refused, the local work stays, and Save is the way out', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    failed.restore();
    const write = vi.mocked(io.writeSceneGlbBody);
    const real = write.getMockImplementation()!;
    let failWrites = true;
    write.mockImplementation((async (...args: Parameters<typeof real>) => {
      if (failWrites) throw new Error('the draft store is full (test)');
      return real(...args);
    }) as typeof real);
    try {
      // 1. The return is recorded and shown, its draft is not written.
      await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow(/draft/i);
      failWrites = false;
      // 2. A further edit is autosaved successfully: this tab has a proof for its current state.
      const pathA = pathOf(w, slideOf(w, CELL_A));
      await w.store.applyOp(sceneSpeed(pathA, 610, speedOf(w, CELL_A) as number));
      await w.store.flushAutosave();
      const mine = (await io.readSceneGlbBody(DRAFT_SLOT))!;
      // 3. Another tab writes the same draft slot (here: the record without this tab's last edit).
      const { encodeDraftDelta } = await import('../src/core/hmi/scene/scene-base-store');
      const { writeSceneGlb } = await import('../src/core/storage/rv-scene-glb-store');
      const record = decodeDraftDelta(mine.glb);
      const foreign = record
        ? encodeDraftDelta({ ...record, draft: { ...record.draft, ops: [] } })
        : new Uint8Array([...mine.glb, 0x20, 0x20, 0x20, 0x20]);
      await writeSceneGlb(DRAFT_SLOT, foreign, {});
      expect((await io.readSceneGlbBody(DRAFT_SLOT))!.revision, 'the slot holds the other tab\'s write').not.toBe(mine.revision);
      // 4. A load now must not take the earlier proof for the slot as it is.
      const log = w.store.document.ops.map((op) => op.id);
      await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow(/draft/i);
      expect(w.store.document.ops.map((op) => op.id), 'the local document was not replaced').toEqual(log);
      expect(speedOf(w, CELL_A)).toBe(610);
      expect(speedOf(w, CELL_B)).toBe(900);
      // The way out: Save writes the local work into the document.
      expect(await w.store.save()).toBe('saved');
      speedInFile(savedBytes(), CELL_A, 610);
      speedInFile(savedBytes(), CELL_B, 900);
    } finally {
      failWrites = false;
      write.mockImplementation(real);
    }
  });

  it('F-3 an edit that is completed while the draft\'s stored revision is being asked is written again before the load goes on', async () => {
    const w = await boot(await layoutBytes());
    const failed = await failedGuardFreeReturn(w);
    failed.restore();
    const write = vi.mocked(io.writeSceneGlbBody);
    const realWrite = write.getMockImplementation()!;
    const ask = vi.mocked(io.sceneGlbBodyRevision);
    const realAsk = ask.getMockImplementation()!;
    let draftWrites = 0;
    let edited = false;
    write.mockImplementation((async (...args: Parameters<typeof realWrite>) => {
      const result = await realWrite(...args);
      if ((args[0] as { sceneId?: string }).sceneId === DRAFT_SLOT) draftWrites++;
      return result;
    }) as typeof realWrite);
    ask.mockImplementation((async (slot: string) => {
      // The first question about the draft slot AFTER a draft was written is the proof's.
      if (!edited && draftWrites > 0 && slot === DRAFT_SLOT) {
        edited = true;
        const pathA = pathOf(w, slideOf(w, CELL_A));
        await w.store.applyOp(sceneSpeed(pathA, 610, speedOf(w, CELL_A) as number));
      }
      return realAsk(slot);
    }) as typeof realAsk);
    try {
      await w.store.openDocument(DOC_ID, { updateUrl: false });
      await w.viewer.whenSceneReady();
      expect(edited, 'the edit arrived during the revision query').toBe(true);
      expect(w.store.getSnapshot().dirty).toBe(true);
      expect(speedOf(w, CELL_B)).toBe(900);
      // Asserted on the resumed LOG and on the saved bytes, not on the view: a resumed delta
      // draft does not show a placement-content edit of its tail (the refold gap of plan-2492,
      // plan-2624 D11 / LOP #704). The data is what a load must not lose.
      const resumed = w.store.document.ops.filter((op) => op.kind === 'setField').map((op) => (op as unknown as { value: unknown }).value);
      expect(resumed, 'the edit made during the proof is in the resumed draft').toContain(610);
      expect(await w.store.save()).toBe('saved');
      speedInFile(savedBytes(), CELL_A, 610);
      speedInFile(savedBytes(), CELL_B, 900);
    } finally {
      write.mockImplementation(realWrite);
      ask.mockImplementation(realAsk);
    }
  });

  it('R2-1 an ordinary op with isCurrent is recorded once it was applied: only the marker is asked again at the recording', async () => {
    const w = await boot(await layoutBytes());
    const path = pathOf(w, slideOf(w, CELL_A));
    const before = w.store.document.ops.length;
    // "Current" until the model shows the new value, i.e. false from the moment the executor applied it.
    await w.store.document.applyOp(sceneSpeed(path, 777, 200), { isCurrent: () => speedOf(w, CELL_A) !== 777 });
    expect(speedOf(w, CELL_A)).toBe(777);
    expect(w.store.document.ops.length, 'applied AND recorded - never applied without a log entry').toBe(before + 1);
  });

  it('R2-2 a load that arrives while the first attempt is still being recorded waits for it and has the returned work in the draft', async () => {
    const w = await boot(await layoutBytes());
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    bound?.dispose(); bound = null;
    const sw = await w.store.baseSwitch();
    const inner = sw as unknown as { bytesOf(id: string): Promise<ArrayBuffer | null> };
    const bytesOf = inner.bytesOf.bind(sw);
    let letGo!: () => void;
    const gate = new Promise<void>((resolve) => { letGo = resolve; });
    inner.bytesOf = async (id) => { await gate; return bytesOf(id); };
    handover.release({ authoredBytes: authored });
    // The marker's executor is waiting; a load comes in meanwhile.
    const opening = w.store.openDocument(DOC_ID, { updateUrl: false });
    // Not a fixed delay: the marker is let go only once the load really waits at the gate
    // (on a loaded machine the open takes longer to get there than any fixed time).
    await vi.waitFor(() => expect((sw as unknown as { settling: unknown }).settling, 'the load waits for the return').not.toBeNull(), { timeout: 20_000 });
    inner.bytesOf = bytesOf;
    letGo();
    await opening;
    await w.viewer.whenSceneReady();
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.replaceLockOwner).toBeNull();
    expect(w.store.getSnapshot().dirty, 'the returned work came back with the draft').toBe(true);
    expect(speedOf(w, CELL_B), 'not the file\'s state').toBe(900);
  });

  it('P1c-4 a base-switch module that cannot be loaded: the return is owed, locked and reported before the import; it is taken once the module loads', async () => {
    const w = await boot(await layoutBytes());
    const { document, handover } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    const authored = await exportAssetGlb(w.viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: w.viewer.registry ?? null });
    bound?.dispose(); bound = null;
    // The lazy module is not there when the release arrives, and its import fails.
    const s = w.store as unknown as { _baseSwitch: unknown; baseSwitch(): Promise<unknown> };
    const loaded = s._baseSwitch;
    const load = s.baseSwitch.bind(w.store);
    s._baseSwitch = null;
    s.baseSwitch = () => Promise.reject(new Error('the chunk could not be loaded (test)'));
    clearAllProblems();
    const fileBefore = savedBytes().slice();
    handover.release({ authoredBytes: authored });
    await w.store.document.runExclusive(async () => {});

    expect(w.store.projectionSuspended).toBe(true);
    expect(w.store.replaceLockOwner?.kind, 'locked without the module').toBe('editor-return');
    expect(w.store.beginProjectionHandover()).toBeNull();
    await vi.waitFor(() => expect(returnProblems().map((p) => p.title)).toContain('Return from editor failed'));
    await expect(w.store.applyOp(sceneSpeed('Layout/Cell_A', 1, 0))).rejects.toThrow(/return from the editor/i);
    await expect(w.store.save()).rejects.toThrow();
    await expect(w.store.openDocument(DOC_ID, { updateUrl: false })).rejects.toThrow();
    expect(savedBytes(), 'nothing written').toEqual(fileBefore);
    expect(w.store.document.ops.some(isReturnMarker)).toBe(false);
    expect(w.store.projectionSuspended, 'the document was not replaced').toBe(true);

    // The module loads after all: the next save takes the return and writes it.
    s._baseSwitch = loaded;
    s.baseSwitch = load;
    expect(await w.store.save()).toBe('saved');
    expect(w.store.document.ops.filter(isReturnMarker)).toHaveLength(1);
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.replaceLockOwner).toBeNull();
    speedInFile(savedBytes(), CELL_B, 900);
  });

  it('P1b H4 a record that cannot be set aside is not overwritten by the next draft write', async () => {
    const frame: RvDraftFrameKey = { projectId: 'p2624', rootDocumentId: 'blocked', occurrence: '' };
    // A shell id IndexedDB refuses as a key makes the shelving fail.
    const shell = { id: undefined as unknown as string, name: 'blocked', base: { kind: 'builtinModel' as const, url: 'x', name: 'blocked' }, createdAt: 1 };
    await saveDocumentDraft({ frame, shell, ops: [{ id: 'f9', ts: 1, schemaV: 1, kind: 'futureKind2700' } as unknown as RvOp] });
    expect(await loadDocumentDraft(frame), 'not applied').toBeNull();
    await saveDocumentDraft({ frame, shell: { ...shell, id: 'blocked' }, ops: [] });
    const { openDraftDb, draftKeyOf } = await import('../src/core/ops/rv-document-drafts');
    const db = await openDraftDb();
    const kept = await new Promise<{ ops: { kind: string }[] } | undefined>((resolve, reject) => {
      const req = db.transaction('frames', 'readonly').objectStore('frames').get(draftKeyOf(frame));
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    db.close();
    expect(kept?.ops.map((op) => op.kind), 'the newer version\'s record is still there').toEqual(['futureKind2700']);

    // R4: the automatic cleanups keep it too - the autosave of a CLEAN document and a range clear.
    const drafts = await import('../src/core/ops/rv-document-drafts');
    const autosave = new drafts.RvDraftAutosave({ frame, shell: () => ({ ...shell, id: 'blocked' }) });
    await autosave.writeNow({ dirty: false, draftOps: [] } as never);
    autosave.dispose();
    await drafts.clearDocumentDraftsForRoot({ projectId: 'p2624', rootDocumentId: 'blocked' });
    await drafts.clearDocumentDraft(frame);
    const readKinds = async (): Promise<string[] | undefined> => {
      const d = await openDraftDb();
      const rec = await new Promise<{ ops: { kind: string }[] } | undefined>((resolve, reject) => {
        const req = d.transaction('frames', 'readonly').objectStore('frames').get(draftKeyOf(frame));
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      d.close();
      return rec?.ops.map((op) => op.kind);
    };
    expect(await readKinds(), 'automatic deletes keep it').toEqual(['futureKind2700']);
    // Only the explicit discard removes it.
    await drafts.discardBlockedDocumentDraft(frame);
    expect(await readKinds()).toBeUndefined();
  });

  it('P1b H5 in a second bind, undo/redo of an earlier return through the editor facade is refused visibly; the marker stays', async () => {
    const w = await boot(await layoutBytes());
    const one = await bind(w);
    await editInEditor(w, one.document, CELL_B, 900);
    await one.handBack();
    const marker = lastOp(w)!;
    const two = await bind(w);
    const facade = bound!;
    clearAllProblems();
    await facade.undo().catch(() => { /* a refusal may also reject */ });
    expect(w.store.document.ops.map((op) => op.id), 'the marker stays').toContain(marker.id);
    expect(returnProblems().map((p) => p.title)).toContain('Undo of "Return from editor" refused');
    await two.handBack();
    // Undo both returns in the scene (the second bind's and the first), then a redo
    // through the editor facade of the next bind is refused too.
    await undo(w);
    await undo(w);
    expect(w.store.document.ops.some((op) => op.id === marker.id)).toBe(false);
    await bind(w);
    clearAllProblems();
    await bound!.redo().catch(() => { /* a refusal may also reject */ });
    expect(w.store.document.ops.some((op) => op.id === marker.id), 'not redone behind the guard').toBe(false);
    expect(returnProblems().map((p) => p.title)).toContain('Redo of "Return from editor" refused');
  });

  it('P1b H6 a duplicate after the return copies the editor value (900), not the pre-return log (500)', async () => {
    const w = await boot(await layoutBytes());
    await w.store.applyOp(sceneSpeed(pathOf(w, slideOf(w, CELL_A)), 500, 200));
    const one = await bind(w);
    const editorPath = await editInEditor(w, one.document, CELL_A, 900);
    expect(editorPath).toMatch(/AuxScene\//);
    await one.handBack();
    expect(speedOf(w, CELL_A)).toBe(900);
    const record = w.planner.store.getSnapshot().placed.find((p) => p.id === CELL_A)!;
    const copyId = await (w.planner as unknown as { _clonePlacement(c: unknown): Promise<string | null> })._clonePlacement(record);
    expect(copyId).toBeTruthy();
    await w.viewer.whenSceneReady();
    await w.store.document.runExclusive(async () => {});
    const copyRoot = (w.planner as unknown as { _objectMap: Map<string, Object3D> })._objectMap.get(copyId!);
    expect(copyRoot, 'the copy is placed').toBeTruthy();
    const copySlide = findByName(copyRoot!, 'Slide');
    expect((copySlide?.userData.realvirtual as { Drive?: { TargetSpeed?: unknown } } | undefined)?.Drive?.TargetSpeed,
      'the copy inherits the value the scene shows').toBe(900);
  });

  it('9.8 a draft with an unknown op kind is set aside, never applied; a known one loads', async () => {
    expect(unknownOpKinds([{ kind: 'setField' }, { kind: 'editorReturn' }])).toEqual([]);
    expect(unknownOpKinds([{ kind: 'composite', ops: [{ kind: 'futureKind2700' }] }])).toEqual(['futureKind2700']);
    const frame = (rootDocumentId: string): RvDraftFrameKey => ({ projectId: 'p2624', rootDocumentId, occurrence: '' });
    const shell = (id: string) => ({ id, name: id, base: { kind: 'builtinModel' as const, url: 'x', name: id }, createdAt: 1 });
    const known: RvOp = { id: 'k1', ts: 1, schemaV: 1, kind: 'editorReturn' } as RvOp;
    await saveDocumentDraft({ frame: frame('known'), shell: shell('known'), ops: [known] });
    await saveDocumentDraft({ frame: frame('future'), shell: shell('future'), ops: [known, { id: 'f1', ts: 1, schemaV: 1, kind: 'futureKind2700' } as unknown as RvOp] });
    await saveDocumentDraft({ frame: frame('nested'), shell: shell('nested'), ops: [{ id: 'c1', ts: 1, schemaV: 1, kind: 'composite', label: 'c', ops: [{ id: 'f2', ts: 1, schemaV: 1, kind: 'futureKind2700' }] } as unknown as RvOp] });

    expect((await loadDocumentDraft(frame('known')))?.ops).toEqual([known]);
    expect(await loadDocumentDraft(frame('future')), 'not applied').toBeNull();
    expect((await listDirtyStack({ projectId: 'p2624', rootDocumentId: 'nested' })), 'not offered for recovery').toEqual([]);
    const shelved = (await listShelvedDocumentDrafts()).map((d) => d.shell.id).sort();
    expect(shelved, 'set aside, not deleted').toEqual(['future', 'nested']);
    expect(await loadDocumentDraft(frame('future')), 'moved off the frame slot').toBeNull();
  });

  it('9.9 the op carries no node path and no reference (node-identity 4/12)', async () => {
    const w = await boot(await layoutBytes());
    const { document, handBack } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    await handBack();
    const marker = lastOp(w)! as unknown as Record<string, unknown>;
    expect(marker.kind).toBe('editorReturn');
    expect(Object.keys(marker).sort()).toEqual(['id', 'kind', 'schemaV', 'ts']);
    expect(RV_OP_ORIGIN.editorReturn).toBe('scene');
    expect(isBaseSwitchOp(marker as unknown as RvOp)).toBe(true);
    expect(opsAfterBaseSwitch([...w.store.document.ops])).toEqual([]);
    // A bake folds nothing from it.
    expect(materialise([marker as unknown as RvOp]).overlay.nodes).toEqual({});
  });

  it('9.11 Descend and "Save settings into model" refuse while a marker is in the log; Back never sees one', async () => {
    const w = await boot(await layoutBytes());
    const priv = w.store as unknown as { _saveSettingsIntoModel(name: string): Promise<{ kind: string; details?: string[] }> };
    // Without a marker: unchanged (nothing to save, no refusal).
    expect((await priv._saveSettingsIntoModel('X')).kind).not.toBe('structural-ops');
    const { document, handBack } = await bind(w);
    await editInEditor(w, document, CELL_B, 900);
    await handBack();
    const outcome = await priv._saveSettingsIntoModel('X');
    expect(outcome.kind).toBe('structural-ops');
    expect(outcome.details).toEqual(['changes made in the editor ("Return from editor" in the history)']);

    // Descend: refused before anything moves, with the message.
    const reference = new Object3D();
    const stackWith = (ops: readonly RvOp[]) => ({ isEmpty: false, depth: 1, top: { doc: { document: { ops, inTransaction: false } } } });
    const host = { openChild: vi.fn(), reloadFrame: vi.fn() };
    const refused = new RvDescendController(stackWith(w.store.document.ops) as never, host as never);
    expect(refused.canDescend(reference)).toEqual({ ok: false, reason: 'editor-return' });
    await expect(refused.descend(reference)).rejects.toThrow(EDITOR_RETURN_DESCEND_REFUSAL);
    expect(host.openChild).not.toHaveBeenCalled();
    // Without a marker the verdict is what it always was.
    const plain = new RvDescendController(stackWith([]) as never, host as never);
    expect(plain.canDescend(reference)).toEqual({ ok: false, reason: 'not-a-reference' });

    // Safety net: a replay:'all' recompose refuses before projection, tree or history move.
    const reload = vi.fn(async () => {});
    const opsBefore = w.store.document.ops.map((op) => op.id);
    await expect(recomposeProjection({ doc: w.store.document, replay: 'all', reload })).rejects.toThrow(EDITOR_RETURN_DESCEND_REFUSAL);
    expect(reload).not.toHaveBeenCalled();
    expect(w.store.document.mode).toBe('scene');
    expect(w.store.document.ops.map((op) => op.id)).toEqual(opsBefore);
  });

  it('9.12 the scene executor routes editorReturn to the base switch, forward and inverse; nested it is refused', async () => {
    const op = { id: 'op_2624_exec', ts: 1, schemaV: 1, kind: 'editorReturn' } as const;
    const applyBaseSwitch = vi.fn(async () => {});
    const ctx = { viewer: {} as never, baseSwitch: { applyBaseSwitch } };
    await applyForward(op as never, ctx);
    await applyInverse(op as never, ctx);
    expect(applyBaseSwitch.mock.calls).toEqual([[op, 'forward'], [op, 'inverse']]);
    await expect(applyForward(op as never, { viewer: {} as never })).rejects.toThrow(/editorReturn needs the planner session/);
    await expect(applyPrimitiveForward(op as never, ctx)).rejects.toThrow(/top-level op/);

    // Embedded in a composite: refused by the document like integrateReference.
    const w = await boot(await layoutBytes());
    await w.store.baseSwitch();
    const before = w.store.document.ops.length;
    await expect(w.store.document.applyOp({
      id: 'op_2624_comp', ts: 1, schemaV: 1, kind: 'composite', label: 'buried', ops: [{ ...op, id: 'op_2624_child' }],
    } as unknown as RvOp)).rejects.toThrow();
    expect(w.store.document.ops.length).toBe(before);
  });
});
