// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-placement-edit-remove-save — customer report FABRIKAM (viewer 6.9.1):
 * "Speichern scheitert mit NodeNotFoundError nach Entfernen einer parametrischen
 * Platzierung."
 *
 * A placement added in THIS session gets a field edit inside it (what
 * `layout.setParams` books: a `setField` on the inner family node, keyed by its
 * runtime path), then the placement is removed (`layout.remove`). The `setField`
 * stays in the op log; `materialise` used to keep its overlay entry although the
 * placement was gone, and the save refused the whole document with
 * `NodeNotFoundError: <Layout>/<Placement>/<inner node>`. Placements the opened
 * file already held were fine (the bake drops edits under removed base
 * placements, D23) — exactly the customer's hypothesis.
 *
 * A re-added placement of the same component takes the free name again, so the
 * stale entry used to resolve against the NEW placement and was saved into it
 * (the customer's workaround "place again, save" worked for that reason).
 *
 * Everything is real: viewer + loader, layout planner, SceneStore, the planner
 * command `layout.remove`, the bake. Only project storage (in-memory fake with
 * CAS) and the OPFS body store are fakes — as in baseline-placement-save-roundtrip.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Group, type Object3D } from 'three';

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
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RV_NODE_ID_KEY } from '../src/core/engine/rv-node-id';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import type { RvOp, RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import type { RVViewer } from '../src/core/rv-viewer';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, findByName, innerDataUrl, jsonNodes, referenceNode, type Booted } from './helpers/nested-placement-fixture';

const DOC_ID = 'doc_layout_fabrikam';
const DOC_PATH = 'scenes/Layout.glb';
const CELL_A = 'plc-cell-a';
const CELL_B = 'plc-cell-b';
const NEW_ID = 'plc-cell-new';
const AGAIN_ID = 'plc-cell-again';

let innerUrl = '';
let docBytes: ArrayBuffer;
let opSeq = 0;
function op<T extends Record<string, unknown>>(body: T): RvScenePrimitiveOp {
  return { id: `op_fabrikam_${++opSeq}`, ts: Date.now(), schemaV: 1, ...body } as unknown as RvScenePrimitiveOp;
}
const T0: [number, number, number] = [0, 0, 0];
const S1: [number, number, number] = [1, 1, 1];
function record(id: string, label: string, position: [number, number, number]): PlacedComponent {
  return { id, catalogId: 'cat:cell', glbUrl: innerUrl, label, position, rotation: T0, scale: S1 };
}
const addPlacement = (id: string, label: string, pos: [number, number, number]) => op({ kind: 'addPlacement', placement: record(id, label, pos) });
const setSpeed = (nodePath: string, value: number) =>
  op({ kind: 'setField', nodePath, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev: 200 });

let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
let urlBefore = '';

interface World { viewer: Booted['h']['viewer']; store: SceneStore; planner: LayoutPlannerPlugin; registry: CommandRegistry }

async function bootWorld(): Promise<World> {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
  const planner = new LayoutPlannerPlugin();
  viewer.use(planner);
  project = installFakeDocumentProject({
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Layout', section: 'scenes' } as never],
    files: { [DOC_PATH]: new Uint8Array(docBytes.slice(0)) },
  });
  store = new SceneStore(viewer);
  // The planner books its removal through the active scene store (point-delete).
  setSceneStore(store);
  await store.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  const registry = new CommandRegistry();
  ensurePlannerCommandsRegistered(registry);
  return { viewer, store, planner, registry };
}

/** The real `layout.remove` command (MCP door), as the customer's `layout.remove`. */
async function removeById(w: World, id: string): Promise<void> {
  const result = await w.registry.execute('layout.remove', { id }, { viewer: w.viewer as unknown as RVViewer, origin: 'mcp' });
  expect(result).toMatchObject({ ok: true, value: { removed: [id] } });
}

function slidePathIn(w: World, placementLabel: string): string {
  const cell = findByName(w.viewer.currentModelRoot!, placementLabel);
  expect(cell, `precondition: ${placementLabel} is placed`).not.toBeNull();
  const slide = findByName(cell!, 'Slide');
  expect(slide, `precondition: ${placementLabel} content materialised`).not.toBeNull();
  return w.viewer.registry!.getPathForNode(slide!)!;
}

function savedBytes(): Uint8Array {
  const bytes = project!.files.get(DOC_PATH);
  if (!bytes) throw new Error('nothing saved');
  return bytes;
}

function placementNodeIds(bytes: Uint8Array): string[] {
  return jsonNodes(bytes)
    .map((n) => (n.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.[RV_NODE_ID_KEY])
    .filter((id): id is string => typeof id === 'string' && id.startsWith('plc-'));
}

function overridesOf(bytes: Uint8Array, name: string): unknown {
  const node = jsonNodes(bytes).find((n) => n.name === name);
  return (node?.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.AssetOverrides;
}

beforeEach(async () => {
  urlBefore = window.location.href;
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearAllProblems();
  await __clearDraftStoresForTests();
  h.bodies.clear();
  if (!innerUrl) innerUrl = await innerDataUrl();
  const root = new Group();
  root.name = 'Layout';
  root.add(referenceNode('Cell_A', CELL_A, innerUrl, true, [10, 0, 0], 'cat:cell'));
  root.add(referenceNode('Cell_B', CELL_B, innerUrl, true, [20, 0, 0], 'cat:cell'));
  docBytes = await objectToGlb(root);
});

afterEach(() => {
  store?.dispose();
  store = null;
  project?.restore();
  project = null;
  booted?.h.dispose();
  booted = null;
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('FABRIKAM 6.9.1: an edit inside a placement added this session, then the placement removed', () => {
  // 30 s (about 3x the slowest isolated run), not the 15 s default: real load, placement, edit and document save: 4.7-6.7 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it('add → edit inside → layout.remove → save succeeds and the placement is gone', { timeout: 30_000 }, async () => {
    const w = await bootWorld();
    await w.store.applyOp(addPlacement(NEW_ID, 'Cell_N', [30, 0, 0]));
    await w.viewer.whenSceneReady();
    await w.store.applyOp(setSpeed(slidePathIn(w, 'Cell_N'), 500));
    await removeById(w, NEW_ID);
    expect(findByName(w.viewer.currentModelRoot!, 'Cell_N')).toBeNull();

    expect(await w.store.save()).toBe('saved');
    expect(placementNodeIds(savedBytes()).sort()).toEqual([CELL_A, CELL_B]);
    expect(jsonNodes(savedBytes()).map((n) => overridesOf(savedBytes(), String(n.name))).filter(Boolean)).toEqual([]);
  });

  it('control: an edit inside a placement the file already held, then layout.remove → save succeeds', async () => {
    const w = await bootWorld();
    await w.store.applyOp(setSpeed(slidePathIn(w, 'Cell_A'), 500));
    await removeById(w, CELL_A);

    expect(await w.store.save()).toBe('saved');
    expect(placementNodeIds(savedBytes())).toEqual([CELL_B]);
    expect(overridesOf(savedBytes(), 'Cell_B')).toBeUndefined();
  });

  it('add → edit → remove → add the same component again: save succeeds and the new one does NOT inherit the removed edit', async () => {
    const w = await bootWorld();
    await w.store.applyOp(addPlacement(NEW_ID, 'Cell_N', [30, 0, 0]));
    await w.viewer.whenSceneReady();
    const stalePath = slidePathIn(w, 'Cell_N');
    await w.store.applyOp(setSpeed(stalePath, 500));
    await removeById(w, NEW_ID);
    // Same component, same place: the planner hands out the free name again.
    await w.store.applyOp(addPlacement(AGAIN_ID, 'Cell_N', [30, 0, 0]));
    await w.viewer.whenSceneReady();
    expect(slidePathIn(w, 'Cell_N'), 'the re-added placement reuses the path').toBe(stalePath);

    expect(await w.store.save()).toBe('saved');
    expect(placementNodeIds(savedBytes()).sort()).toEqual([AGAIN_ID, CELL_A, CELL_B].sort());
    expect(overridesOf(savedBytes(), 'Cell_N')).toBeUndefined();
  });

  it('undo of the remove brings the placement AND its edit back into the save; redo removes both again', async () => {
    const w = await bootWorld();
    await w.store.applyOp(addPlacement(NEW_ID, 'Cell_N', [30, 0, 0]));
    await w.viewer.whenSceneReady();
    await w.store.applyOp(setSpeed(slidePathIn(w, 'Cell_N'), 500));
    await removeById(w, NEW_ID);

    await w.store.undo();
    await w.viewer.whenSceneReady();
    expect(findByName(w.viewer.currentModelRoot!, 'Cell_N'), 'undo restored the placement').not.toBeNull();
    expect(await w.store.save()).toBe('saved');
    expect(placementNodeIds(savedBytes()).sort()).toEqual([CELL_A, CELL_B, NEW_ID].sort());
    expect(JSON.stringify(overridesOf(savedBytes(), 'Cell_N'))).toContain('500');

    await w.store.redo();
    expect(findByName(w.viewer.currentModelRoot!, 'Cell_N'), 'redo removed it again').toBeNull();
    expect(await w.store.save()).toBe('saved');
    expect(placementNodeIds(savedBytes()).sort()).toEqual([CELL_A, CELL_B]);
    expect(overridesOf(savedBytes(), 'Cell_N')).toBeUndefined();
  });

  it('the log after the remove materialises no overlay entry under the removed placement', async () => {
    const w = await bootWorld();
    await w.store.applyOp(addPlacement(NEW_ID, 'Cell_N', [30, 0, 0]));
    await w.viewer.whenSceneReady();
    const cellPath = w.viewer.registry!.getPathForNode(findByName(w.viewer.currentModelRoot!, 'Cell_N') as Object3D)!;
    await w.store.applyOp(setSpeed(slidePathIn(w, 'Cell_N'), 500));
    await removeById(w, NEW_ID);
    const m = materialise(w.store.document.ops as RvOp[]);
    expect(Object.keys(m.overlay.nodes).filter((p) => p === cellPath || p.startsWith(`${cellPath}/`))).toEqual([]);
    expect(m.placements.map((p) => p.id)).toEqual([]);
  });
});
