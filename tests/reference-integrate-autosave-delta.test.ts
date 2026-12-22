// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 2 step 2 — after "integrate reference" the draft autosave
 * stores the base ONCE and then only the delta (`scene-base-store.ts`).
 *
 * The bytes of a base-switch marker go into the body store once
 * (`draft/~base/<draft key>/<marker op id>`); the draft slot then holds a small
 * record naming that entry plus the ops after the marker. No bake runs in the
 * autosave. Opening the document reads the entry, checks pointer and content
 * hash, and folds the ops on load; a missing or altered entry sets the draft
 * aside, reports a problem and opens the file. Save, discard and an abandoned
 * marker remove the entries; what a crash leaves behind is removed on the next
 * open.
 *
 * Real viewer, real SceneStore with planner, the REAL body store (localStorage
 * pointers + OPFS blobs): the io module is only wrapped so calls can be counted
 * and single writes be refused. No wall-clock waits: the autosave is driven
 * through `flushAutosave()`, store work through `bases.settled()`.
 *
 * contract-documents-projects 5 (nothing here deletes a document's bytes), 6
 * (the base entry is written with "must not exist yet", the draft with the
 * revision it read), 7 (still the two save cases); contract-node-identity 12
 * (the op log stays the only truth: the record carries ops, the entry is a
 * cache of the marker); contract-bake-picking 1 and 2 (the view changes only by
 * loading bytes through the one recipe).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Group, type Object3D } from 'three';

type AnyFns = Record<string, unknown>;
const mocks = vi.hoisted(() => ({
  /** Every function of a module wrapped so it can be counted and overridden; the default is the real one. */
  wrapAll: (module: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(module).map(([k, v]) => [k, typeof v === 'function' ? vi.fn(v as (...a: unknown[]) => unknown) : v])),
}));

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async (original) => mocks.wrapAll(await original<AnyFns>()));
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', async (original) => {
  const module = await original<AnyFns>();
  return { ...module, bakeIntoGlb: vi.fn(module.bakeIntoGlb as (...a: unknown[]) => unknown) };
});

import * as io from '../src/core/hmi/scene/rv-scene-glb-io';
import * as bake from '../src/core/hmi/scene/rv-scene-glb-bake';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import {
  HELD_PREBASE_MAX_BYTES, HELD_PREBASE_MAX_BYTES_LOW_MEMORY, HELD_PREBASE_MAX_COUNT, heldBaseLimits,
  type SceneBaseSwitch,
} from '../src/core/hmi/scene/scene-base-switch';
import {
  DRAFT_DELTA_FORMAT, DRAFT_DELTA_MAX_BYTES, PROBLEM_AUTOSAVE_FULL_DOCUMENT, PROBLEM_DRAFT_BASE_MISSING, PROBLEM_INTEGRATE_UNDO_UNAVAILABLE,
  decodeDraftDelta, isGlbBytes, type DraftDeltaRecord,
} from '../src/core/hmi/scene/scene-base-store';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { clearAllBlobs, putBlob } from '../src/core/storage/rv-opfs-blobs';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { integratedNodeId } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  SLIDE_NODE_ID, bootRealLoaderViewer, dataUrlOf, findByName, jsonNodes, makeSignalInner, referenceNode,
  type Booted,
} from './helpers/nested-placement-fixture';

const DOC_ID = 'doc_delta_2492';
const DOC_PATH = 'scenes/Delta2492.glb';
const DRAFT_SLOT = `draft/${DOC_ID}`;
/** A draft record with a handful of ops; a baked body of this fixture is far above it. */
const RECORD_MAX_BYTES = 64 * 1024;

const cellId = (i: number): string => `plc-cell-${String.fromCharCode(97 + i)}`;
const cellName = (i: number): string => `Cell_${String.fromCharCode(65 + i)}`;
const CELL_A = cellId(0);
const CELL_B = cellId(1);
const SLIDE_A = integratedNodeId(CELL_A, SLIDE_NODE_ID);

let innerUrl = '';

async function layoutDocument(count = 2): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'Layout';
  for (let i = 0; i < count; i++) {
    root.add(referenceNode(cellName(i), cellId(i), innerUrl, true, [10 * (i + 1), 0, 5 * i], 'cat:cell'));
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
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Delta2492', section: 'scenes' } as never],
    files: { [DOC_PATH]: copy.slice() },
  });
  store = new SceneStore(viewer);
  await store.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  return { viewer, store, planner, sw: await store.baseSwitch() };
}

/** The tab closes: viewer, store and project go, the browser's storage stays. */
function teardown(): void {
  store?.dispose(); store = null;
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
}

let opSeq = 0;
function op<T extends Record<string, unknown>>(body: T): RvScenePrimitiveOp {
  return { id: `op_delta_${++opSeq}`, ts: Date.now(), schemaV: 1, ...body } as unknown as RvScenePrimitiveOp;
}

const round = (v: number): number => Math.round(v * 1e4) / 1e4;
type Rv = Record<string, Record<string, unknown>>;
const rvOf = (n: Record<string, unknown>): Rv => ((n.extras as { realvirtual?: Rv } | undefined)?.realvirtual ?? {}) as Rv;

/** What a GLB holds, read from its JSON only. */
function fileState(bytes: ArrayBuffer | Uint8Array) {
  const nodes = jsonNodes(bytes);
  const n = nodes.find((x) => (rvOf(x).NodeId as unknown as string) === SLIDE_A);
  const m = n?.matrix as number[] | undefined;
  return {
    references: nodes.filter((x) => rvOf(x).AssetReference).map((x) => rvOf(x).NodeId as unknown as string).sort(),
    integrated: nodes.filter((x) => rvOf(x).IntegratedReference).map((x) => rvOf(x).NodeId as unknown as string).sort(),
    slideA: n ? { speed: rvOf(n).Drive?.TargetSpeed ?? null, x: round(m ? m[12] : ((n.translation as number[] | undefined) ?? [0, 0, 0])[0]) } : null,
  };
}

/** One placed cell as the live view shows it. */
function liveCell(w: World, name: string, placementId: string) {
  const cell = findByName(w.viewer.currentModelRoot!, name);
  if (!cell) return null;
  const derived = integratedNodeId(placementId, SLIDE_NODE_ID);
  let slide: Object3D | null = null;
  cell.traverse((n) => { if (!slide && n !== cell && (identityIdOf(n) === derived || identityIdOf(n) === SLIDE_NODE_ID)) slide = n; });
  const sl = slide as Object3D | null;
  return {
    reference: !!getAssetReference(cell),
    integrated: !getAssetReference(cell) && !!sl && identityIdOf(sl) === derived,
    slideSpeed: sl ? ((sl.userData.realvirtual as Rv | undefined)?.Drive?.TargetSpeed ?? null) : null,
    slideX: sl ? round(sl.position.x) : null,
  };
}

type Privates = {
  _bakeCurrent(): Promise<Uint8Array | null>;
  _ensureBaseBytes(): Promise<ArrayBuffer | null>;
};
const priv = (s: SceneStore): Privates => s as unknown as Privates;

async function integrate(w: World, ids: string[], opts?: { all?: boolean }): Promise<void> {
  await w.sw.integrate(ids, opts);
  await w.viewer.whenSceneReady();
  await w.sw.bases.settled();
}
async function undo(w: World): Promise<void> { await w.store.undo(); await w.viewer.whenSceneReady(); await w.sw.bases.settled(); }

/** Run the pending autosave now and wait for every store write behind it. */
async function autosave(w: World): Promise<void> {
  await w.store.flushAutosave();
  await w.sw.bases.settled();
}

function slideOf(w: World, cell: string): { node: Object3D; path: string } {
  const node = findByName(findByName(w.viewer.currentModelRoot!, cell)!, 'Slide')!;
  return { node, path: w.viewer.registry!.getPathForNode(node)! };
}
const setSpeed = (path: string, value: number, prev: number): RvScenePrimitiveOp =>
  op({ kind: 'setField', nodePath: path, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev });
function moveX(w: World, cell: string, dx: number): { op: RvScenePrimitiveOp; x: number } {
  const slide = slideOf(w, cell);
  const q = slide.node.quaternion.toArray() as [number, number, number, number];
  const { x, y, z } = slide.node.position;
  return {
    x: round(x + dx),
    op: op({
      kind: 'transformNode', nodePath: slide.path,
      transform: { position: [x + dx, y, z], quaternion: q },
      prev: { position: [x, y, z], quaternion: q },
    }),
  };
}

// ─── The body store, as the browser holds it ────────────────────────────

const baseSlots = (): string[] => io.listBaseSlots(DRAFT_SLOT).sort();
const draftPointer = () => io.sceneGlbBodyPointer(DRAFT_SLOT);
async function draftBytes(): Promise<Uint8Array | null> {
  return (await io.readSceneGlbBody(DRAFT_SLOT))?.glb ?? null;
}
async function draftRecord(): Promise<DraftDeltaRecord> {
  const bytes = await draftBytes();
  expect(bytes, 'a draft exists').not.toBeNull();
  expect(isGlbBytes(bytes!), 'the draft is a record, not a baked body').toBe(false);
  const record = decodeDraftDelta(bytes!);
  expect(record, 'the draft record is well-formed').not.toBeNull();
  return record!;
}
const bakes = (): number => vi.mocked(bake.bakeIntoGlb).mock.calls.length;
const baseWrites = (): number =>
  vi.mocked(io.writeSceneGlbBody).mock.calls.filter((c) => c[0].sceneId.startsWith('draft/~base/')).length;
const getProblemsSnapshot = () => getProblems();
/** The problems of THIS feature (the fixture reports signal-name collisions of its own). */
const OWN_CODES = new Set([PROBLEM_AUTOSAVE_FULL_DOCUMENT, PROBLEM_DRAFT_BASE_MISSING, PROBLEM_INTEGRATE_UNDO_UNAVAILABLE]);
const ownProblems = () => getProblemsSnapshot().filter((p) => OWN_CODES.has(p.code));
const problemCodes = (): string[] => ownProblems().map((p) => p.code).sort();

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
  await __clearDraftStoresForTests();
  vi.mocked(io.writeSceneGlbBody).mockClear();
  vi.mocked(bake.bakeIntoGlb).mockClear();
  if (!innerUrl) innerUrl = dataUrlOf(await objectToGlb(makeSignalInner()));
});

afterEach(async () => {
  teardown();
  vi.restoreAllMocks();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  clearSceneSyncNotices();
  localStorage.clear();
  await clearAllBlobs();
});

describe('plan-2492 — after an integration the autosave stores the base once and then the delta', () => {
  it('T1 + T2: the autosave writes a small record and does not bake; the base is written once per marker', async () => {
    const w = await bootWorld(await layoutDocument());
    await integrate(w, [CELL_A]);
    expect(baseSlots(), 'the marker bytes are stored when the marker runs').toHaveLength(1);
    expect(baseWrites()).toBe(1);
    const baseSlot = baseSlots()[0];
    expect(baseSlot.startsWith(`draft/~base/${DOC_ID}/`)).toBe(true);
    const basePointer = io.sceneGlbBodyPointer(baseSlot)!;
    const stored = (await io.readSceneGlbBody(baseSlot))!;
    expect(fileState(stored.glb).integrated, 'the entry IS the state after integrating').toEqual([CELL_A]);

    // T1 — no bake in the autosave, a record under the byte bound.
    const bakesBefore = bakes();
    await autosave(w);
    expect(bakes() - bakesBefore, 'T1: the autosave bakes nothing').toBe(0);
    let record = await draftRecord();
    expect(draftPointer()!.size, 'T1: the draft is small').toBeLessThan(RECORD_MAX_BYTES);
    expect(record.format).toBe(DRAFT_DELTA_FORMAT);
    expect(DRAFT_DELTA_MAX_BYTES, 'writer and reader agree on what a record may weigh').toBe(io.DRAFT_RECORD_MAX_BYTES);
    expect(io.baseSlotNamedBy((await draftBytes())!)).toBe(baseSlot);
    expect(record.base).toEqual({ slot: baseSlot, sha256: basePointer.sha, markerOpId: w.store.document.ops[0].id });
    expect(record.draft.bytesCache, 'the op-draft stamp names the base entry').toEqual({ slot: baseSlot, revision: basePointer.sha, floor: 0 });
    expect(record.draft.ops, 'nothing after the marker yet').toEqual([]);
    expect(await w.store.hasDocumentDraft(DOC_ID), 'the draft slot answers "a draft exists" as before').toBe(true);

    // T2 — a second and a third autosave write the delta, never the base again.
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 500, 200));
    await autosave(w);
    record = await draftRecord();
    expect(record.draft.ops.map((o) => o.kind)).toEqual(['setField']);
    await w.store.applyOp(moveX(w, 'Cell_A', 0.25).op);
    await autosave(w);
    record = await draftRecord();
    expect(record.draft.ops.map((o) => o.kind)).toEqual(['setField', 'transformNode']);
    expect(draftPointer()!.size).toBeLessThan(RECORD_MAX_BYTES);
    expect(bakes() - bakesBefore, 'still no bake').toBe(0);
    expect(baseWrites(), 'T2: the base was written exactly once').toBe(1);
    expect(baseSlots()).toEqual([baseSlot]);
    expect(io.sceneGlbBodyPointer(baseSlot)!.sha).toBe(basePointer.sha);
    // The file is untouched, and nothing but drafts was written (documents-projects 7).
    expect(fileState(project!.files.get(DOC_PATH)!).references).toEqual([CELL_A, CELL_B]);
    expect(vi.mocked(io.writeSceneGlbBody).mock.calls.every((c) => c[0].sceneId.startsWith('draft/'))).toBe(true);
    expect(problemCodes()).toEqual([]);
    expect(w.sw.stats()).toMatchObject({ held: 1, inMemory: 1, stored: 1, inLog: 1 });

    // After a save the entries are gone (T5); the next change stores the base of
    // the marker once more and is a delta again, not a baked body per autosave.
    expect(await w.store.save()).toBe('saved');
    await w.sw.bases.settled();
    expect(baseSlots()).toEqual([]);
    expect(draftPointer()).toBeNull();
    const bakesAfterSave = bakes();
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 900, 500));
    await autosave(w);
    record = await draftRecord();
    expect(record.draft.ops.map((o) => o.kind), 'the ops after the marker: two saved, one new').toEqual(['setField', 'transformNode', 'setField']);
    expect(record.baseline, 'the saved ones are baseline').toBe(2);
    expect(baseWrites(), 'once more, and only once').toBe(2);
    expect(baseSlots()).toEqual([baseSlot]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 950, 900));
    await autosave(w);
    expect(baseWrites()).toBe(2);
    expect(bakes() - bakesAfterSave, 'no bake in these autosaves either').toBe(0);
  }, 300_000);

  it('T3 + T5: crash recovery brings marker and later ops back as "unsaved"; the next change is a delta again; save writes the file and clears draft and bases', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    const moved = moveX(w, 'Cell_A', 0.25);
    await w.store.applyOp(moved.op);
    await autosave(w);
    const baseSlot = baseSlots()[0];
    const before = await draftRecord();
    expect(before.draft.ops.map((o) => o.kind)).toEqual(['setField', 'transformNode']);

    teardown(); // the tab is gone; pointers and blobs stay
    clearAllProblems();
    vi.mocked(io.writeSceneGlbBody).mockClear();
    vi.mocked(bake.bakeIntoGlb).mockClear();
    w = await bootWorld(docBytes);

    // T3 — the state is back, and it is unsaved.
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ reference: false, integrated: true, slideSpeed: 700, slideX: moved.x });
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ reference: true });
    expect(w.planner.store.getSnapshot().placed.map((p) => p.id)).toEqual([CELL_B]);
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(w.store.getSnapshot().dirty, 'T3: shown as unsaved').toBe(true);
    // The marker is the ROOT now, not an op: the log holds the ops after it.
    expect(w.store.document.ops.map((o) => o.kind)).toEqual(['setField', 'transformNode']);
    expect(w.store.document.ops.map((o) => o.id)).toEqual(before.draft.ops.map((o) => o.id));
    expect(fileState((await priv(w.store)._ensureBaseBytes())!).integrated, 'the stored entry is the bake source').toEqual([CELL_A]);
    expect(baseSlots(), 'the base the draft stands on survived the open').toEqual([baseSlot]);
    expect(problemCodes()).toEqual([]);

    // The next change is saved as a delta again: no bake, no second base.
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 800, 700));
    await autosave(w);
    const after = await draftRecord();
    expect(after.base).toEqual(before.base);
    expect(after.draft.ops.map((o) => o.kind)).toEqual(['setField', 'transformNode', 'setField']);
    expect(bakes(), 'T3: the follow-up autosave bakes nothing').toBe(0);
    expect(baseWrites(), 'T3: and writes no base').toBe(0);
    expect(draftPointer()!.size).toBeLessThan(RECORD_MAX_BYTES);

    // What undo shows after a recovery: the ops after the marker, not the marker.
    expect(w.store.canUndo()).toBe(true);
    await undo(w); await undo(w); await undo(w);
    expect(w.store.canUndo(), 'no undo beyond the restored base').toBe(false);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 200 });
    expect(w.store.getSnapshot().dirty, 'still unsaved: the integration is not in the file').toBe(true);
    await w.store.redo(); await w.store.redo(); await w.store.redo();
    await w.viewer.whenSceneReady();

    // T5 — save bakes base + ops into the file and clears up.
    expect(await w.store.save()).toBe('saved');
    await w.sw.bases.settled();
    const file = fileState(project!.files.get(DOC_PATH)!);
    expect(file.integrated).toEqual([CELL_A]);
    expect(file.references).toEqual([CELL_B]);
    expect(file.slideA).toEqual({ speed: 800, x: moved.x });
    expect(draftPointer(), 'T5: no draft').toBeNull();
    expect(baseSlots(), 'T5: no base entry of this document').toEqual([]);
    expect(await w.store.hasDocumentDraft(DOC_ID)).toBe(false);
    expect(w.store.getSnapshot().dirty).toBe(false);

    // The same in this recovered session, whose base is the ROOT of the log: the
    // next change stores it once more and is a delta again.
    const bakesAfterSave = bakes();
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 850, 800));
    await autosave(w);
    const again = await draftRecord();
    expect(again.base).toEqual(before.base);
    expect(again.baseline, 'the three saved ops are baseline').toBe(3);
    expect(again.draft.ops).toHaveLength(4);
    expect(baseWrites()).toBe(1);
    expect(bakes() - bakesAfterSave).toBe(0);
    expect(await w.store.save()).toBe('saved');
    expect(fileState(project!.files.get(DOC_PATH)!).slideA).toEqual({ speed: 850, x: moved.x });
    expect(baseSlots()).toEqual([]);

    // And the saved file opens clean, with nothing left to resume.
    const saved = project!.files.get(DOC_PATH)!.slice();
    teardown();
    w = await bootWorld(saved);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 850, slideX: moved.x });
    expect(w.store.getSnapshot().dirty).toBe(false);
    expect(w.store.document.ops).toEqual([]);
  }, 300_000);

  it('T4: two markers — recovery shows the state after the second; the first base stays only while undo reaches it', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 640, 200));
    await autosave(w);
    const first = await draftRecord();
    await integrate(w, [CELL_B]);
    await autosave(w);
    const second = await draftRecord();
    expect(second.base.markerOpId).toBe(w.store.document.ops[2].id);
    expect(second.base.slot).not.toBe(first.base.slot);
    expect(second.draft.ops, 'the ops before the second marker are IN its bytes').toEqual([]);
    // Both entries exist: the second is the base, the first is what undo of the second shows.
    expect(baseSlots()).toEqual([first.base.slot, second.base.slot].sort());
    expect(baseWrites()).toBe(2);
    // In memory only the effective base.
    expect(w.sw.stats()).toMatchObject({ held: 2, inMemory: 1, stored: 2, inLog: 2 });
    expect(w.sw.held.has(second.base.markerOpId)).toBe(true);

    // Undo of the second marker reads the first base back from the store.
    await undo(w);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 640 });
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ reference: true });
    expect(w.sw.stats()).toMatchObject({ inMemory: 1, inLog: 1, inRedo: 1 });
    expect(w.sw.held.has(first.base.markerOpId), 'the base shown again is the one in memory').toBe(true);
    await w.store.redo();
    await w.viewer.whenSceneReady();
    await w.sw.bases.settled();
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ integrated: true });
    await autosave(w);
    expect((await draftRecord()).base).toEqual(second.base);

    // A new session: the state after the SECOND marker, and no undo history —
    // so the first base is reachable by nothing and goes on the open.
    teardown();
    w = await bootWorld(docBytes);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 640 });
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ integrated: true });
    expect(w.planner.store.getSnapshot().placed).toEqual([]);
    expect(w.store.getSnapshot().dirty).toBe(true);
    expect(w.store.canUndo()).toBe(false);
    expect(baseSlots(), 'only the base the draft names is left').toEqual([second.base.slot]);
  }, 300_000);

  it('T6: an abandoned marker, a discard and the leftover of a crash lose their base entries', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await autosave(w);
    const marker = w.store.document.ops[0].id;
    expect(baseSlots()).toHaveLength(1);

    // Undo to before the marker: the draft no longer stands on the entry …
    await undo(w);
    await autosave(w);
    const draft = await draftBytes();
    expect(draft === null || isGlbBytes(draft), 'no record names the entry any more').toBe(true);
    // … which redo can still reach, until the redo branch is given up.
    expect(w.sw.stats()).toMatchObject({ inLog: 0, inRedo: 1, inMemory: 0 });
    expect(baseSlots()).toHaveLength(1);
    await w.store.applyOp(op({ kind: 'setCamera', preset: { px: 1, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }, prev: null }));
    await w.sw.bases.settled();
    expect(w.store.document.redoBranch().some((o) => o.id === marker)).toBe(false);
    expect(baseSlots(), 'T6: undo before the marker + a new op: the entry is gone').toEqual([]);
    expect(w.sw.stats()).toMatchObject({ held: 0, stored: 0 });

    // Discard: draft and entries go together.
    await integrate(w, [CELL_A]);
    await autosave(w);
    await draftRecord();
    expect(baseSlots()).toHaveLength(1);
    await w.store.discard();
    await w.viewer.whenSceneReady();
    expect(draftPointer(), 'T6: discard drops the draft').toBeNull();
    expect(baseSlots(), 'T6: and its base entries').toEqual([]);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ reference: true });

    // A crash between two steps: an entry nothing names. Found on the next open.
    await integrate(w, [CELL_A]);
    await autosave(w);
    const named = (await draftRecord()).base.slot;
    const orphan = io.baseSlotFor(DRAFT_SLOT, 'op_of_a_session_that_crashed');
    await io.writeSceneGlbBody({ sceneId: orphan, name: 'orphan', glb: new Uint8Array(docBytes), expectedRevision: null });
    // An entry of ANOTHER draft whose key starts with this one's: not this document's to remove.
    const foreign = io.baseSlotFor(`${DRAFT_SLOT}/copy`, 'op_other');
    await io.writeSceneGlbBody({ sceneId: foreign, name: 'foreign', glb: new Uint8Array(docBytes).slice(0, 64), expectedRevision: null });
    expect(baseSlots()).toEqual([named, orphan].sort());
    teardown();
    w = await bootWorld(docBytes);
    expect(baseSlots(), 'T6: the orphan is removed, the named entry kept').toEqual([named]);
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true });
    expect(io.sceneGlbBodyPointer(foreign), 'the entry of another draft is untouched').not.toBeNull();
  }, 300_000);

  it('T7: a missing or altered base entry — the draft is set aside, a problem is reported, the document opens from its file', async () => {
    const docBytes = await layoutDocument();
    const cases: Array<{ name: string; damage(baseSlot: string, sha: string): Promise<void> }> = [
      { name: 'missing', damage: async (slot) => { await io.dropSceneGlbBody(slot); } },
      {
        name: 'other bytes under the same slot',
        damage: async (slot) => {
          await io.dropSceneGlbBody(slot);
          await io.writeSceneGlbBody({ sceneId: slot, name: 'x', glb: new Uint8Array(docBytes), expectedRevision: null });
        },
      },
      {
        name: 'altered bytes under the same hash',
        damage: async (_slot, sha) => { await putBlob(sha, new Blob([new Uint8Array(docBytes)])); },
      },
    ];
    for (const c of cases) {
      localStorage.clear();
      await clearAllBlobs();
      clearAllProblems();
      let w = await bootWorld(docBytes);
      await integrate(w, [CELL_A]);
      await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
      await autosave(w);
      const record = await draftRecord();
      const draftSha = draftPointer()!.sha;
      teardown();
      await c.damage(record.base.slot, record.base.sha256);

      w = await bootWorld(docBytes);
      // Opened from the FILE: nothing integrated, nothing guessed.
      expect(liveCell(w, 'Cell_A', CELL_A), c.name).toMatchObject({ reference: true, integrated: false, slideSpeed: 200 });
      expect(w.planner.store.getSnapshot().placed.map((p) => p.id).sort(), c.name).toEqual([CELL_A, CELL_B]);
      expect(w.store.document.ops, c.name).toEqual([]);
      expect(w.store.getSnapshot().dirty, c.name).toBe(false);
      // The draft is kept aside, not deleted and not in the draft slot.
      expect(draftPointer(), c.name).toBeNull();
      const aside = io.listSetAsideBodies(DOC_ID);
      expect(aside.map((a) => a.sha), c.name).toEqual([draftSha]);
      expect(problemCodes(), c.name).toEqual([PROBLEM_DRAFT_BASE_MISSING]);
      expect(ownProblems()[0].detail, c.name).toMatch(/opened from its file/);
      teardown();
    }
  }, 600_000);

  it('a record draft that went stale is set aside like any draft, keeps its base entry through a save, and can be restored', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    await autosave(w);
    const record = await draftRecord();
    const draftSha = draftPointer()!.sha;
    teardown();

    // The file changed underneath (another program, a pull): plan-546 sets the draft aside.
    w = await bootWorld(await layoutDocument(3));
    expect(w.planner.store.getSnapshot().placed, 'opened from the changed file').toHaveLength(3);
    expect(draftPointer()).toBeNull();
    expect(io.listSetAsideBodies(DOC_ID).map((a) => a.sha)).toEqual([draftSha]);
    expect(baseSlots(), 'the open keeps the entry the set-aside record names').toEqual([record.base.slot]);
    expect(problemCodes(), 'a stale draft is not a damaged one').toEqual([]);

    // Work goes on and is saved: the save drops the draft's entries, not this one.
    await w.store.applyOp(op({ kind: 'setCamera', preset: { px: 1, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }, prev: null }));
    await autosave(w);
    expect(await w.store.save()).toBe('saved');
    expect(baseSlots()).toEqual([record.base.slot]);

    // Restore brings the record back, and it resumes on its base.
    expect(await w.store.restoreStaleDraft(DOC_ID)).toBe(true);
    await w.viewer.whenSceneReady();
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 700 });
    expect(w.planner.store.getSnapshot().placed.map((p) => p.id)).toEqual([CELL_B]);
    expect(w.store.getSnapshot().dirty).toBe(true);
    expect(problemCodes()).toEqual([]);
  }, 300_000);

  it('T8: the base cannot be stored — the integration succeeds, the autosave bakes as before, a problem says so', async () => {
    const w = await bootWorld(await layoutDocument());
    const real = vi.mocked(io.writeSceneGlbBody).getMockImplementation()!;
    const realStored = vi.mocked(io.sceneGlbBodyStored).getMockImplementation()!;
    try {
    // A full quota: every write of a base entry is refused.
    vi.mocked(io.writeSceneGlbBody).mockImplementation(async (write) => {
      if (write.sceneId.startsWith('draft/~base/')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return real(write);
    });
    await integrate(w, [CELL_A]);
    expect(liveCell(w, 'Cell_A', CELL_A), 'the integration itself did not fail').toMatchObject({ integrated: true });
    expect(baseSlots()).toEqual([]);
    expect(problemCodes()).toEqual([PROBLEM_AUTOSAVE_FULL_DOCUMENT]);
    expect(ownProblems()[0]).toMatchObject({ severity: 'warning', title: 'Autosave writes the whole document' });
    expect(ownProblems()[0].detail).toMatch(/quota/i);

    const bakesBefore = bakes();
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    await autosave(w);
    expect(bakes() - bakesBefore, 'the autosave bakes like before this step').toBe(1);
    const draft = (await draftBytes())!;
    expect(isGlbBytes(draft)).toBe(true);
    expect(fileState(draft)).toMatchObject({ integrated: [CELL_A], references: [CELL_B], slideA: { speed: 700 } });
    // The bytes stay in memory, where they were before this step.
    expect(w.sw.stats()).toMatchObject({ held: 1, inMemory: 1, stored: 0 });

    // The same without a store that keeps bytes at all (a private window): the
    // pointer is written, the bytes are not there.
    vi.mocked(io.writeSceneGlbBody).mockImplementation(real);
    vi.mocked(io.sceneGlbBodyStored).mockImplementation(async () => false);
    await integrate(w, [CELL_B]);
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ integrated: true });
    expect(baseSlots(), 'a pointer without bytes is not left behind').toEqual([]);
    await autosave(w);
    expect(isGlbBytes((await draftBytes())!)).toBe(true);
    expect(fileState((await draftBytes())!).integrated).toEqual([CELL_A, CELL_B]);
    // Undo still works from memory.
    await undo(w);
    expect(liveCell(w, 'Cell_B', CELL_B)).toMatchObject({ reference: true });
    expect(liveCell(w, 'Cell_A', CELL_A)).toMatchObject({ integrated: true, slideSpeed: 700 });
    } finally {
      vi.mocked(io.writeSceneGlbBody).mockImplementation(real);
      vi.mocked(io.sceneGlbBodyStored).mockImplementation(realStored);
    }
  }, 300_000);

  it('T9: what is kept beside the last marker is bounded by count and by bytes; a refused undo is a problem entry', async () => {
    // The decided bounds, and the smaller one on a device with little memory.
    expect(HELD_PREBASE_MAX_COUNT).toBe(3);
    expect(HELD_PREBASE_MAX_BYTES).toBe(512 * 1024 * 1024);
    expect(HELD_PREBASE_MAX_BYTES_LOW_MEMORY).toBe(128 * 1024 * 1024);
    const nav = navigator as unknown as Record<string, unknown>;
    const hadOwn = Object.prototype.hasOwnProperty.call(nav, 'deviceMemory');
    Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 4 });
    expect(heldBaseLimits()).toEqual({ maxCount: 3, maxBytes: HELD_PREBASE_MAX_BYTES_LOW_MEMORY });
    Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: 8 });
    expect(heldBaseLimits()).toEqual({ maxCount: 3, maxBytes: HELD_PREBASE_MAX_BYTES });
    if (!hadOwn) delete nav.deviceMemory;

    const count = 4;
    const ids = Array.from({ length: count }, (_, i) => cellId(i));
    const w = await bootWorld(await layoutDocument(count));
    // By count: the last marker and ONE base before it.
    w.sw.limits = { maxCount: 1, maxBytes: Number.MAX_SAFE_INTEGER };
    for (const id of ids.slice(0, 3)) await integrate(w, [id]);
    const markers = w.store.document.ops.map((o) => o.id);
    expect(w.sw.stats()).toMatchObject({ held: 2, inMemory: 1, stored: 2, inLog: 3 });
    expect(baseSlots()).toEqual([markers[1], markers[2]].map((id) => io.baseSlotFor(DRAFT_SLOT, id)).sort());
    expect(w.sw.has(markers[0]), 'the oldest base went first').toBe(false);

    // By bytes: one entry of this fixture is larger than the bound, so only the last marker stays.
    const oneBase = io.sceneGlbBodyPointer(io.baseSlotFor(DRAFT_SLOT, markers[2]))!.size;
    w.sw.limits = { maxCount: 3, maxBytes: oneBase - 1 };
    await integrate(w, [ids[3]]);
    const last = w.store.document.ops[3].id;
    expect(w.sw.stats()).toMatchObject({ held: 1, inMemory: 1, stored: 1, inLog: 4 });
    expect(baseSlots()).toEqual([io.baseSlotFor(DRAFT_SLOT, last)]);

    // The state is complete although older bases are gone.
    expect(fileState((await priv(w.store)._bakeCurrent())!).integrated).toEqual([...ids].sort());

    // Undo of the last marker needs the base before it, which is not held: refused, visibly.
    expect(problemCodes()).toEqual([]);
    const before = w.store.document.ops.length;
    await undo(w);
    expect(w.store.document.ops.length, 'the refused undo changed nothing').toBe(before);
    expect(liveCell(w, cellName(3), ids[3])).toMatchObject({ integrated: true });
    expect(problemCodes()).toEqual([PROBLEM_INTEGRATE_UNDO_UNAVAILABLE]);
    expect(ownProblems()[0]).toMatchObject({ severity: 'warning', title: 'This integration cannot be undone' });
  }, 600_000);

  it('T10 (gap 1): a failed open of foreign content puts the log back WITH the bytes of its markers', async () => {
    const w = await bootWorld(await layoutDocument());
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    const marker = w.store.document.ops[0].id;
    expect(w.sw.stats()).toMatchObject({ held: 1, inMemory: 1 });

    // The load of a shared link fails AFTER the store installed the foreign log.
    const load = vi.spyOn(w.viewer, 'loadScene').mockRejectedValueOnce(new Error('could not be parsed'));
    await expect(w.store.openTransient(makeDraftScene({ kind: 'builtin', url: 'https://example.test/foreign.glb', label: 'Foreign' }, 'Foreign')))
      .rejects.toThrow(/could not be parsed/);
    load.mockRestore();

    // The workspace is the document again, its log holds the marker …
    expect(w.store.isTransient()).toBe(false);
    expect(w.store.document.ops.map((o) => o.kind)).toEqual(['integrateReference', 'setField']);
    // … and the marker still has its bytes: the log can be baked and saved.
    expect(w.sw.held.has(marker), 'the bytes of the marker were not dropped by the failed open').toBe(true);
    expect(fileState((await priv(w.store)._ensureBaseBytes())!).integrated).toEqual([CELL_A]);
    const baked = fileState((await priv(w.store)._bakeCurrent())!);
    expect(baked).toMatchObject({ integrated: [CELL_A], references: [CELL_B], slideA: { speed: 700 } });
    expect(await w.store.save()).toBe('saved');
    expect(fileState(project!.files.get(DOC_PATH)!)).toMatchObject({ integrated: [CELL_A], slideA: { speed: 700 } });
  }, 300_000);
});
