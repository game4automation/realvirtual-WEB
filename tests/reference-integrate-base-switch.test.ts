// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 2 step 1 — the base switch as a MARKER OP in the one op log
 * (contract-node-identity 12; Gate rule 4b).
 *
 * `integrateReference` is an op. The effective base of the document is the bytes
 * of the last marker in the log, only the ops after it are baked, undo over the
 * marker shows the previous base with its log again, redo the new one. The view
 * changes only by loading bytes through the one recipe (contract-bake-picking
 * 1 and 2) — `auditIdIndex()` holds after every step (node-identity 7).
 *
 * Real viewer, real SceneStore with planner, one library part placed several
 * times. The insert step itself is still the provisional function
 * (`rv-scene-glb-bake-integrate.ts`); Phase 1 replaces it by the core.
 *
 * Covers the steps a) to g) of the durchstich and the four risk cases T-R1 to
 * T-R4 of the plan. No wall-clock waits: the autosave is driven through
 * `flushAutosave()` and the store's own write functions.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Box3, Group, type Object3D } from 'three';

const h = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>(), revision: 0 }));

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => {
    const glb = h.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
  }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => {
    h.bodies.set(write.sceneId, write.glb);
    return { revision: `rev${++h.revision}`, target: 'opfs' as const };
  }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { HELD_PREBASE_MAX_COUNT, type SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { onSceneSyncEvent, clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { MAX_OP_HISTORY } from '../src/core/ops/rv-op-utils';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { integratedNodeId } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import type { RvOp, RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  SLIDE_NODE_ID, bootRealLoaderViewer, dataUrlOf, findByName, jsonNodes, makeSignalInner, referenceNode, toArrayBuffer,
  type Booted,
} from './helpers/nested-placement-fixture';

const DOC_ID = 'doc_integrate_2492';
const DOC_PATH = 'scenes/Integrate2492.glb';
const DOC_URL = `rvproject:${DOC_PATH}`;
const DRAFT_SLOT = `draft/${DOC_ID}`;
const CLEAN = { unindexed: [], stale: [], wrong: [] };
/** The last marker of the log plus what is kept beside it (was MAX_HELD_BASE_SWITCHES = 4 before the bound went by bytes too). */
const MAX_HELD = HELD_PREBASE_MAX_COUNT + 1;

const cellId = (i: number): string => `plc-cell-${String.fromCharCode(97 + i)}`;
const cellName = (i: number): string => `Cell_${String.fromCharCode(65 + i)}`;
const CELL_A = cellId(0);
const CELL_B = cellId(1);
const SLIDE_A = integratedNodeId(CELL_A, SLIDE_NODE_ID);
const SLIDE_B = integratedNodeId(CELL_B, SLIDE_NODE_ID);

let innerUrl = '';

/** A layout that places the same library part `count` times. */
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
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Integrate2492', section: 'scenes' } as never],
    files: { [DOC_PATH]: copy.slice() },
  });
  store = new SceneStore(viewer);
  await store.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  return { viewer, store, planner, sw: await store.baseSwitch() };
}

function teardown(): void {
  store?.dispose(); store = null;
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
}

let opSeq = 0;
function op<T extends Record<string, unknown>>(body: T): RvScenePrimitiveOp {
  return { id: `op_2492_${++opSeq}`, ts: Date.now(), schemaV: 1, ...body } as unknown as RvScenePrimitiveOp;
}

const round = (v: number): number => Math.round(v * 1e4) / 1e4;

function worldBox(root: Object3D): number[] {
  root.updateMatrixWorld(true);
  const b = new Box3().setFromObject(root);
  return [...b.min.toArray(), ...b.max.toArray()].map(round);
}

type Rv = Record<string, Record<string, unknown>>;
const rvOf = (n: Record<string, unknown>): Rv => ((n.extras as { realvirtual?: Rv } | undefined)?.realvirtual ?? {}) as Rv;

/** What a GLB holds, read from its JSON only. */
function fileState(bytes: ArrayBuffer | Uint8Array) {
  const nodes = jsonNodes(bytes);
  const ids = nodes.map((n) => rvOf(n).NodeId as unknown as string | undefined).filter((x): x is string => !!x);
  const slide = (id: string) => {
    const n = nodes.find((node) => (rvOf(node).NodeId as unknown) === id);
    if (!n) return null;
    const m = n.matrix as number[] | undefined;
    const x = m ? m[12] : ((n.translation as number[] | undefined) ?? [0, 0, 0])[0];
    return { speed: rvOf(n).Drive?.TargetSpeed ?? null, x: round(x) };
  };
  return {
    references: nodes.filter((n) => rvOf(n).AssetReference).map((n) => rvOf(n).NodeId as unknown as string).sort(),
    integrated: nodes.filter((n) => rvOf(n).IntegratedReference).map((n) => rvOf(n).NodeId as unknown as string).sort(),
    ids: ids.length,
    uniqueIds: new Set(ids).size,
    slideA: slide(SLIDE_A),
    slideB: slide(SLIDE_B),
    meshes: ((parseGlbChunks(toArrayBuffer(bytes)).json as { meshes?: unknown[] }).meshes ?? []).length,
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
    slideId: sl ? identityIdOf(sl) : null,
    slideSpeed: sl ? ((sl.userData.realvirtual as Rv | undefined)?.Drive?.TargetSpeed ?? null) : null,
  };
}

function liveState(w: World) {
  const registry = w.viewer.registry!;
  const addresses = registry.getRegisteredAddresses();
  const snapshot = w.store.getSnapshot();
  return {
    placed: w.planner.store.getSnapshot().placed.map((p) => p.id).sort(),
    occurrences: registry.getRegisteredOccurrences().sort(),
    audit: registry.auditIdIndex(),
    addressesUnique: addresses.length === new Set(addresses).size,
    cellA: liveCell(w, 'Cell_A', CELL_A),
    cellB: liveCell(w, 'Cell_B', CELL_B),
    sceneBox: worldBox(w.viewer.currentModelRoot!),
    canUndo: w.store.canUndo(),
    canRedo: w.store.canRedo(),
    dirty: snapshot.dirty,
    undoLabel: snapshot.undoLabel,
    redoLabel: snapshot.redoLabel,
    switches: w.sw.stats(),
    ops: w.store.document.ops.length,
    kinds: w.store.document.ops.map((o) => o.kind),
  };
}

type Privates = {
  _bakeCurrent(): Promise<Uint8Array | null>;
  _ensureBaseBytes(): Promise<ArrayBuffer | null>;
  _ensureRootBytes(): Promise<ArrayBuffer | null>;
  _autosaveBody(): Promise<void>;
  _writeBody(slot: string, expectedRevision?: string | null): Promise<string | null>;
  _workspace: { transient?: boolean } | null;
};
const priv = (s: SceneStore): Privates => s as unknown as Privates;

async function settle(w: World): Promise<void> {
  await w.viewer.whenSceneReady();
}

async function integrate(w: World, ids: string[], opts?: { all?: boolean }): Promise<void> {
  await w.sw.integrate(ids, opts);
  await settle(w);
}

async function undo(w: World): Promise<void> { await w.store.undo(); await settle(w); }
async function redo(w: World): Promise<void> { await w.store.redo(); await settle(w); }

function slideOf(w: World, cell: string): { node: Object3D; path: string } {
  const node = findByName(findByName(w.viewer.currentModelRoot!, cell)!, 'Slide')!;
  return { node, path: w.viewer.registry!.getPathForNode(node)! };
}

const setSpeed = (path: string, value: number, prev: number): RvScenePrimitiveOp =>
  op({ kind: 'setField', nodePath: path, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev });

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const boxNear = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-3);

function log(label: string, value: unknown): void {
  // eslint-disable-next-line no-console
  console.log(`P21-2492 ${label} ${JSON.stringify(value)}`);
}

beforeEach(async () => {
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearAllProblems();
  clearSceneSyncNotices();
  await __clearDraftStoresForTests();
  h.bodies.clear();
  if (!innerUrl) innerUrl = dataUrlOf(await objectToGlb(makeSignalInner()));
});

afterEach(() => {
  teardown();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  clearSceneSyncNotices();
});

describe('plan-2492 — integrateReference is a marker op in the one log', () => {
  it('a) integrate, b) edit own content, c) second integrate, d) undo/redo, e) save + fresh open, g) id index', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    const live0 = liveState(w);
    const box0 = live0.sceneBox;
    expect(live0.placed).toEqual([CELL_A, CELL_B]);
    expect(live0.audit).toEqual(CLEAN);

    // ── a) integrate Cell_A ──────────────────────────────────────────────
    const t0 = performance.now();
    await integrate(w, [CELL_A]);
    const integrateMs = Math.round(performance.now() - t0);
    let live = liveState(w);
    let file = fileState((await priv(w.store)._ensureBaseBytes())!);
    expect(live.cellA, 'a: A is own content').toMatchObject({ reference: false, integrated: true, slideId: SLIDE_A });
    expect(live.placed, 'a: no placement A').toEqual([CELL_B]);
    expect(live.occurrences).not.toContain(CELL_A);
    expect(live.cellB, 'a: placement B unchanged').toMatchObject({ reference: true, slideId: SLIDE_NODE_ID });
    expect(boxNear(live.sceneBox, box0), 'a: scene box equal').toBe(true);
    expect(file.references).toEqual([CELL_B]);
    expect(file.integrated).toEqual([CELL_A]);
    expect(file.ids, 'a: ids unique in the file').toBe(file.uniqueIds);
    expect(live.addressesUnique).toBe(true);
    expect(live.audit, 'g after a').toEqual(CLEAN);
    // The integration IS an op: the log holds the marker, the label comes from the op table.
    expect(live.kinds).toEqual(['integrateReference']);
    expect(live.undoLabel).toBe('Undo: Integrate reference');
    expect(live.canUndo).toBe(true);
    expect(live.dirty).toBe(true);
    expect(live.switches).toMatchObject({ held: 1, inLog: 1, inRedo: 0 });
    // The root (what the log starts on) is untouched: the marker owns the base.
    expect(fileState((await priv(w.store)._ensureRootBytes())!).references).toEqual([CELL_A, CELL_B]);

    // ── b) edit an integrated child: component value + move ─────────────
    const slideA = slideOf(w, 'Cell_A');
    await w.store.applyOp(setSpeed(slideA.path, 500, 200));
    const baseX = file.slideA!.x;
    const movedX = round(baseX + 0.25);
    const q = slideA.node.quaternion.toArray() as [number, number, number, number];
    await w.store.applyOp(op({
      kind: 'transformNode', nodePath: slideA.path,
      transform: { position: [movedX, slideA.node.position.y, slideA.node.position.z], quaternion: q },
      prev: { position: [baseX, slideA.node.position.y, slideA.node.position.z], quaternion: q },
    }));
    file = fileState((await priv(w.store)._bakeCurrent())!);
    live = liveState(w);
    expect(file.slideA, 'b: value and move at the derived node').toEqual({ speed: 500, x: movedX });
    expect(file.references).toEqual([CELL_B]);
    expect(file.integrated).toEqual([CELL_A]);
    expect(file.ids).toBe(file.uniqueIds);
    expect(live.kinds, 'b: two ops AFTER the marker').toEqual(['integrateReference', 'setField', 'transformNode']);
    expect(live.audit, 'g after b').toEqual(CLEAN);

    // ── c) integrate Cell_B on the switched base ────────────────────────
    await integrate(w, [CELL_B]);
    live = liveState(w);
    file = fileState((await priv(w.store)._ensureBaseBytes())!);
    expect(live.cellA).toMatchObject({ integrated: true, slideId: SLIDE_A, slideSpeed: 500 });
    expect(live.cellB).toMatchObject({ integrated: true, slideId: SLIDE_B });
    expect(live.placed).toEqual([]);
    expect(file.slideA, 'c: changes of b) are in the second marker bytes').toEqual({ speed: 500, x: movedX });
    expect(file.slideB?.speed).toBe(200);
    expect(file.integrated).toEqual([CELL_A, CELL_B]);
    expect(file.references).toEqual([]);
    expect(file.ids).toBe(file.uniqueIds);
    expect(live.occurrences).toEqual(['']);
    expect(live.audit, 'g after c').toEqual(CLEAN);
    expect(live.kinds).toEqual(['integrateReference', 'setField', 'transformNode', 'integrateReference']);
    expect(live.switches).toMatchObject({ held: 2, inLog: 2, inRedo: 0 });
    // Only the ops after the LAST marker are baked: the bake of the current state
    // equals the marker bytes in content (nothing after it yet).
    expect(fileState((await priv(w.store)._bakeCurrent())!)).toMatchObject({ integrated: [CELL_A, CELL_B], slideA: { speed: 500, x: movedX } });

    // ── d) undo / redo across the markers ───────────────────────────────
    const t1 = performance.now();
    await undo(w);
    const undoMs = Math.round(performance.now() - t1);
    live = liveState(w);
    file = fileState((await priv(w.store)._bakeCurrent())!);
    expect(live.cellB, 'd1: B is a placement again').toMatchObject({ reference: true, slideId: SLIDE_NODE_ID });
    expect(live.placed).toEqual([CELL_B]);
    expect(live.cellA, 'd1: A still integrated, b) kept').toMatchObject({ integrated: true, slideId: SLIDE_A, slideSpeed: 500 });
    expect(file.slideA).toEqual({ speed: 500, x: movedX });
    expect(live.kinds, 'd1: the log of the first base is back').toEqual(['integrateReference', 'setField', 'transformNode']);
    expect(live.redoLabel).toBe('Redo: Integrate reference');
    expect(live.switches).toMatchObject({ inLog: 1, inRedo: 1 });
    expect(live.audit, 'g after d1').toEqual(CLEAN);

    const t2 = performance.now();
    await redo(w);
    const redoMs = Math.round(performance.now() - t2);
    live = liveState(w);
    file = fileState((await priv(w.store)._ensureBaseBytes())!);
    expect(live.cellA).toMatchObject({ integrated: true, slideSpeed: 500 });
    expect(live.cellB).toMatchObject({ integrated: true });
    expect(live.placed).toEqual([]);
    expect(file.slideA).toEqual({ speed: 500, x: movedX });
    expect(live.audit, 'g after d2').toEqual(CLEAN);

    let steps = 0;
    while (w.store.canUndo() && steps < 10) { await undo(w); steps++; }
    live = liveState(w);
    file = fileState((await priv(w.store)._bakeCurrent())!);
    expect(steps, 'd3: four undo steps (marker, move, value, marker)').toBe(4);
    expect(live.placed).toEqual([CELL_A, CELL_B]);
    expect(live.cellA).toMatchObject({ reference: true, integrated: false, slideId: SLIDE_NODE_ID });
    expect(live.cellB).toMatchObject({ reference: true });
    expect(file.references).toEqual([CELL_A, CELL_B]);
    expect(file.integrated).toEqual([]);
    expect(boxNear(live.sceneBox, box0), 'd3: scene box of the start').toBe(true);
    expect(live.dirty, 'd3: clean again — dirty follows the log').toBe(false);
    expect(live.ops).toBe(0);
    expect(live.audit, 'g after d3').toEqual(CLEAN);

    steps = 0;
    while (w.store.canRedo() && steps < 10) { await redo(w); steps++; }
    live = liveState(w);
    file = fileState((await priv(w.store)._bakeCurrent())!);
    expect(steps, 'd4: four redo steps').toBe(4);
    expect(live.cellA).toMatchObject({ integrated: true });
    expect(live.cellB).toMatchObject({ integrated: true });
    expect(live.placed).toEqual([]);
    expect(file.slideA).toEqual({ speed: 500, x: movedX });
    expect(file.integrated).toEqual([CELL_A, CELL_B]);
    expect(file.ids).toBe(file.uniqueIds);
    expect(live.audit, 'g after d4').toEqual(CLEAN);

    // ── e) save, open in a fresh store ──────────────────────────────────
    expect(await w.store.save()).toBe('saved');
    const saved = project!.files.get(DOC_PATH)!;
    file = fileState(saved);
    expect(file.references).toEqual([]);
    expect(file.integrated).toEqual([CELL_A, CELL_B]);
    expect(file.ids).toBe(file.uniqueIds);
    expect(file.slideA).toEqual({ speed: 500, x: movedX });
    expect(w.store.getSnapshot().dirty).toBe(false);

    teardown();
    clearAllProblems();
    h.bodies.clear();
    w = await bootWorld(saved);
    live = liveState(w);
    expect(live.cellA).toMatchObject({ integrated: true, slideSpeed: 500 });
    expect(live.cellB).toMatchObject({ integrated: true });
    expect(live.placed).toEqual([]);
    expect(live.occurrences).toEqual(['']);
    expect(live.dirty).toBe(false);
    expect(live.canUndo).toBe(false);
    expect(live.audit, 'g after e').toEqual(CLEAN);

    log('timings.mini', { integrateMs, undoMs, redoMs });
  }, 300_000);

  it('f) an unsaved draft with an integration reloads as own content, and bakes on', async () => {
    const docBytes = await layoutDocument();
    let w = await bootWorld(docBytes);
    await integrate(w, [CELL_A]);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 700, 200));
    await priv(w.store)._autosaveBody();
    const draft = fileState(h.bodies.get(DRAFT_SLOT)!);
    expect(draft.integrated, 'f: the draft body holds the integration').toEqual([CELL_A]);
    expect(draft.references).toEqual([CELL_B]);
    expect(draft.slideA?.speed).toBe(700);
    const onDisk = fileState(project!.files.get(DOC_PATH)!);
    expect(onDisk.references, 'f: the file is untouched').toEqual([CELL_A, CELL_B]);

    teardown(); // the tab closes; the draft slot survives
    clearAllProblems();
    w = await bootWorld(docBytes);
    const live = liveState(w);
    expect(live.cellA).toMatchObject({ integrated: true, slideId: SLIDE_A, slideSpeed: 700 });
    expect(live.cellB).toMatchObject({ reference: true });
    expect(live.placed).toEqual([CELL_B]);
    expect(live.dirty, 'f: shown as unsaved').toBe(true);
    expect(live.audit, 'g after f').toEqual(CLEAN);
    // The restored draft is a root like any other: a further edit of own content bakes.
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 800, 700));
    const rebaked = fileState((await priv(w.store)._bakeCurrent())!);
    expect(rebaked.slideA?.speed).toBe(800);
    expect(rebaked.integrated).toEqual([CELL_A]);
    expect(rebaked.ids).toBe(rebaked.uniqueIds);
  }, 300_000);

  it('history view: label from the op table; an op through applyPlanned or a transaction leaves no stale redo branch', async () => {
    const w = await bootWorld(await layoutDocument());
    await integrate(w, [CELL_A]);
    expect(w.store.describeUndo()).toBe('Undo: Integrate reference');
    await undo(w);
    expect(w.store.describeRedo()).toBe('Redo: Integrate reference');
    expect(w.sw.stats()).toMatchObject({ held: 1, inLog: 0, inRedo: 1 });

    // An edit that does NOT go through `SceneStore.applyOp`: the document's planned apply.
    const slideB = slideOf(w, 'Cell_B');
    await w.store.document.applyPlanned(() => ({ op: setSpeed(slideB.path, 300, 200) as RvOp, result: true }));
    expect(w.store.canRedo(), 'the redo branch ended with the new edit').toBe(false);
    expect(w.sw.stats(), 'and its bytes are not held any more').toMatchObject({ held: 0, inLog: 0, inRedo: 0 });
    expect(liveState(w).cellA).toMatchObject({ reference: true });

    // The same through a transaction.
    await integrate(w, [CELL_A]);
    await undo(w);
    expect(w.store.canRedo()).toBe(true);
    await w.store.withTransaction('Speed', async () => {
      await w.store.applyOp(setSpeed(slideOf(w, 'Cell_B').path, 350, 300));
    });
    expect(w.store.canRedo()).toBe(false);
    expect(w.sw.stats()).toMatchObject({ held: 0, inRedo: 0 });

    // A marker is a top-level entry: inside a transaction it is refused, nothing changes.
    const before = liveState(w);
    const token = w.store.beginTransaction('Bulk');
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(/transaction/);
    await w.store.abortTransaction(token);
    await settle(w);
    const after = liveState(w);
    expect(after.kinds).toEqual(before.kinds);
    expect(after.cellA).toMatchObject({ reference: true });
    expect(after.audit).toEqual(CLEAN);
  }, 300_000);

  it('a scene setting changed BEFORE a marker is part of the marker bytes and survives every later bake', async () => {
    const hzOf = (bytes: ArrayBuffer | Uint8Array): unknown => {
      const scenes = (parseGlbChunks(toArrayBuffer(bytes)).json as { scenes?: Array<{ extras?: { realvirtual?: Rv } }> }).scenes ?? [];
      return scenes[0]?.extras?.realvirtual?.SceneSettings?.fixedTimeStepHz ?? null;
    };
    const w = await bootWorld(await layoutDocument());
    expect(hzOf((await priv(w.store)._bakeCurrent())!)).toBeNull();
    await w.store.applyOp(op({ kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: 250, prev: null }));
    await integrate(w, [CELL_A]);
    expect(hzOf((await priv(w.store)._ensureBaseBytes())!), 'in the marker bytes').toBe(250);
    expect(hzOf((await priv(w.store)._bakeCurrent())!), 'in a bake after the marker').toBe(250);
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 320, 200));
    expect(hzOf((await priv(w.store)._bakeCurrent())!)).toBe(250);
    await undo(w); // the edit
    await undo(w); // the marker: the previous base with the setting op folded on top
    expect(liveState(w).cellA).toMatchObject({ reference: true });
    expect(hzOf((await priv(w.store)._bakeCurrent())!), 'the setting is still an op of the log').toBe(250);
    await undo(w); // the setting
    expect(hzOf((await priv(w.store)._bakeCurrent())!)).toBeNull();
    expect(liveState(w).dirty).toBe(false);
    await redo(w); await redo(w);
    expect(liveState(w).cellA).toMatchObject({ integrated: true });
    expect(hzOf((await priv(w.store)._bakeCurrent())!)).toBe(250);
  }, 300_000);

  it('T-R1: an autosave that falls into a base undo ends with a draft of the restored base', async () => {
    // Autosave errors as the banner sees them: reported, and withdrawn by the next good write.
    const seen: string[] = [];
    const standing = new Set<string>();
    const off = onSceneSyncEvent((event) => {
      if (event.type === 'clear') { standing.delete(event.id); return; }
      if (event.notice.kind !== 'autosave-error') return;
      standing.add(event.id);
      seen.push(event.notice.reason);
    });
    try {
      const w = await bootWorld(await layoutDocument());
      await integrate(w, [CELL_A]);
      await w.store.flushAutosave();
      expect(fileState(h.bodies.get(DRAFT_SLOT)!).integrated, 'the draft of the integrated state exists').toEqual([CELL_A]);

      // (1) What the debounce timer would start, started while the undo is queued.
      const undoing = w.store.undo();
      const autosave = priv(w.store)._autosaveBody();
      await Promise.all([undoing, autosave]);
      await settle(w);
      let draft = fileState(h.bodies.get(DRAFT_SLOT)!);
      expect(draft.references, 'T-R1 (1): the draft is the restored base').toEqual([CELL_A, CELL_B]);
      expect(draft.integrated).toEqual([]);
      expect(liveState(w).audit).toEqual(CLEAN);

      // (2) The harder interleaving: a body write that is ALREADY past the queue
      // when the base redo starts (no `whenDocumentSettled` in front of it).
      const racing = priv(w.store)._writeBody(DRAFT_SLOT, null).then(() => 'written', (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`);
      const redoing = w.store.redo();
      const outcome = await racing;
      await redoing;
      await settle(w);
      log('T-R1.racing-write', { outcome });
      const mid = fileState(h.bodies.get(DRAFT_SLOT)!);
      // Whatever the racing write did, the slot never holds a MIX of the two bases.
      expect([same(mid.integrated, []) && same(mid.references, [CELL_A, CELL_B]), same(mid.integrated, [CELL_A]) && same(mid.references, [CELL_B])])
        .toContain(true);
      expect(mid.ids).toBe(mid.uniqueIds);
      // The change announced by the redo re-arms the autosave; flushed, the draft is the new base.
      await w.store.flushAutosave();
      draft = fileState(h.bodies.get(DRAFT_SLOT)!);
      expect(draft.integrated, 'T-R1 (2): after the redo the draft is the integrated base').toEqual([CELL_A]);
      expect(draft.references).toEqual([CELL_B]);
      expect(liveState(w).audit).toEqual(CLEAN);
      log('T-R1.autosave-errors', { seen, standing: [...standing] });
      expect([...standing], 'no autosave error is left standing').toEqual([]);
    } finally {
      off();
    }
  }, 300_000);

  it('T-R2: a save is the undo floor — no undo across it, the file keeps the integration, later edits bake onto the marker', async () => {
    const w = await bootWorld(await layoutDocument());
    await integrate(w, [CELL_A]);
    expect(await w.store.save()).toBe('saved');
    expect(fileState(project!.files.get(DOC_PATH)!).integrated).toEqual([CELL_A]);
    let live = liveState(w);
    expect(live.dirty).toBe(false);
    expect(live.canUndo, 'the scene store never undoes across a save (markSaved floor)').toBe(false);
    expect(live.kinds, 'the marker stays in the log below the floor').toEqual(['integrateReference']);
    expect(live.switches).toMatchObject({ held: 1, inLog: 1 });

    await undo(w); // refused by the floor: nothing happens
    live = liveState(w);
    expect(live.cellA).toMatchObject({ integrated: true });
    expect(live.dirty).toBe(false);
    expect(live.kinds).toEqual(['integrateReference']);
    expect(await w.store.save(), 'nothing to save again').toBe('no-op');
    expect(fileState(project!.files.get(DOC_PATH)!).integrated).toEqual([CELL_A]);

    // An edit after the save: its undo stops at the floor, the integration stays.
    await w.store.applyOp(setSpeed(slideOf(w, 'Cell_A').path, 640, 200));
    expect(liveState(w).dirty).toBe(true);
    await undo(w);
    live = liveState(w);
    expect(live.cellA).toMatchObject({ integrated: true, slideSpeed: 200 });
    expect(live.canUndo).toBe(false);
    expect(live.dirty).toBe(false);
    await redo(w);
    // Saved, it is baked onto the marker's bytes, not onto the old file bytes.
    expect(await w.store.save()).toBe('saved');
    const file = fileState(project!.files.get(DOC_PATH)!);
    expect(file.integrated).toEqual([CELL_A]);
    expect(file.references).toEqual([CELL_B]);
    expect(file.slideA?.speed).toBe(640);
    expect(file.ids).toBe(file.uniqueIds);
    expect(w.store.canUndo()).toBe(false);
    expect(w.sw.stats()).toMatchObject({ held: 1, inLog: 1 });
  }, 300_000);

  it('T-R3: "integrate all" is ONE marker and holds ONE base; held bases are bounded', async () => {
    const count = MAX_HELD + 2;
    const ids = Array.from({ length: count }, (_, i) => cellId(i));
    let w = await bootWorld(await layoutDocument(count));
    const single = fileState((await priv(w.store)._ensureBaseBytes())!);

    await integrate(w, ids, { all: true });
    let live = liveState(w);
    const all = fileState((await priv(w.store)._ensureBaseBytes())!);
    expect(live.kinds, 'one marker for all placements').toEqual(['integrateReference']);
    expect(live.undoLabel).toBe('Undo: Integrate all references');
    expect(live.switches).toMatchObject({ held: 1, inLog: 1 });
    expect(all.integrated).toEqual([...ids].sort());
    expect(all.references).toEqual([]);
    expect(all.ids).toBe(all.uniqueIds);
    expect(live.placed).toEqual([]);
    expect(live.audit).toEqual(CLEAN);
    log('T-R3.all', { placements: count, meshesBefore: single.meshes, meshesAfter: all.meshes, heldBytes: live.switches.bytes });
    await undo(w); // ONE step takes all of them back
    live = liveState(w);
    expect(live.placed).toEqual([...ids].sort());
    expect(live.ops).toBe(0);
    expect(live.audit).toEqual(CLEAN);

    // One marker per placement: the cache holds at most MAX_HELD.
    teardown();
    clearAllProblems();
    h.bodies.clear();
    w = await bootWorld(await layoutDocument(count));
    for (const id of ids) {
      await integrate(w, [id]);
      expect(w.sw.stats().held).toBeLessThanOrEqual(MAX_HELD);
    }
    live = liveState(w);
    expect(live.switches).toMatchObject({ held: MAX_HELD, inLog: count });
    expect(live.placed).toEqual([]);
    // The state is complete although older bases are gone: the last marker owns the base.
    expect(fileState((await priv(w.store)._bakeCurrent())!).integrated).toEqual([...ids].sort());
    // Undo works as far as the previous base is held, then refuses and changes nothing.
    let done = 0;
    for (let i = 0; i < count; i++) {
      const before = w.store.document.ops.length;
      await undo(w);
      if (w.store.document.ops.length === before) break;
      done++;
    }
    expect(done, 'the newest markers can be undone, the older ones not any more').toBe(MAX_HELD - 1);
    live = liveState(w);
    expect(live.placed.length).toBe(done);
    expect(live.canUndo, 'the refused marker is still the top of the log').toBe(true);
    expect(live.audit).toEqual(CLEAN);
    expect(w.sw.stats().held).toBeLessThanOrEqual(MAX_HELD);
    // Redo brings them back from the held bytes.
    for (let i = 0; i < done; i++) await redo(w);
    live = liveState(w);
    expect(live.placed).toEqual([]);
    expect(live.switches).toMatchObject({ held: MAX_HELD, inLog: count, inRedo: 0 });
    expect(live.audit).toEqual(CLEAN);
    // A save makes everything below the floor unreachable: one held base is left.
    expect(await w.store.save()).toBe('saved');
    expect(w.sw.stats()).toMatchObject({ held: 1, inLog: count });
    expect(fileState(project!.files.get(DOC_PATH)!).integrated).toEqual([...ids].sort());
  }, 600_000);

  it('T-R4: a base switch keeps the identity of the document; a foreign or transient document is refused', async () => {
    const w = await bootWorld(await layoutDocument());
    const url0 = w.viewer.currentModelUrl;
    const openId0 = w.viewer.documentOpenId;
    expect(url0, 'the document is known by its project url, not by a blob').toBe(DOC_URL);
    expect(w.viewer.currentModelScope).toBeNull();
    for (const step of ['integrate', 'undo', 'redo'] as const) {
      if (step === 'integrate') await integrate(w, [CELL_A]);
      else if (step === 'undo') await undo(w);
      else await redo(w);
      expect(w.viewer.currentModelUrl, `${step}: identity url kept (model plugins, camera presets)`).toBe(url0);
      expect(w.viewer.currentModelScope, `${step}: scope`).toBeNull();
      expect(w.viewer.documentOpenId, `${step}: the same opening`).toBe(openId0);
      expect(w.store.documentIdentity(), `${step}: document identity`).toMatchObject({ documentId: DOC_ID });
    }
    await undo(w);

    // A document of another project (a library asset opened as such): the reload
    // would not carry its scope, so the switch is refused before anything changes.
    const scope = { providerId: 'library-projects', sourceId: 'lib-1' };
    Object.defineProperty(w.viewer, 'currentModelScope', { configurable: true, get: () => scope });
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(/another project/);
    expect(w.viewer.currentModelScope).toBe(scope);
    delete (w.viewer as unknown as Record<string, unknown>).currentModelScope;
    expect(liveState(w).kinds).toEqual([]);
    expect(liveState(w).cellA).toMatchObject({ reference: true });

    // A transient workspace persists nothing and therefore integrates nothing.
    priv(w.store)._workspace!.transient = true;
    await expect(w.sw.integrate([CELL_A])).rejects.toThrow(/open project/);
    priv(w.store)._workspace!.transient = false;
    expect(liveState(w).kinds).toEqual([]);
    expect(liveState(w).audit).toEqual(CLEAN);
  }, 300_000);

  it('history cap: a marker that leaves the log through MAX_OP_HISTORY keeps the base of the ops after it', async () => {
    const w = await bootWorld(await layoutDocument());
    await integrate(w, [CELL_A]);
    const marker = w.store.document.ops[0];
    // A full log behind the marker, without applying 499 edits: file-level ops that fold to one preset.
    const filler: RvOp[] = Array.from({ length: MAX_OP_HISTORY - 2 }, (_, i) => op({
      kind: 'setCamera', preset: { px: i, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }, prev: null,
    }) as RvOp);
    w.store.document.restoreHistory({
      ops: [marker, ...filler], redoOps: [], baselineIds: [], baselineFloor: 0, metaDirty: false,
    });
    expect(w.store.document.ops.length).toBe(MAX_OP_HISTORY - 1);

    const slide = slideOf(w, 'Cell_A');
    await w.store.applyOp(setSpeed(slide.path, 410, 200)); // the log is full, the marker at its front
    expect(w.store.document.ops[0].id).toBe(marker.id);
    expect(fileState((await priv(w.store)._ensureRootBytes())!).integrated, 'the marker bytes became the root').toEqual([CELL_A]);
    await w.store.applyOp(op({ kind: 'setCamera', preset: { px: 9, py: 9, pz: 9, tx: 0, ty: 0, tz: 0 }, prev: null }));
    expect(w.store.document.ops.length).toBe(MAX_OP_HISTORY);
    expect(w.store.document.ops.some((o) => o.id === marker.id), 'the cap dropped the marker').toBe(false);
    expect(w.sw.stats()).toMatchObject({ held: 0, inLog: 0 });
    const file = fileState((await priv(w.store)._bakeCurrent())!);
    expect(file.integrated, 'the integration survives the cap').toEqual([CELL_A]);
    expect(file.references).toEqual([CELL_B]);
    expect(file.slideA?.speed).toBe(410);
    expect(file.ids).toBe(file.uniqueIds);
  }, 300_000);
});
