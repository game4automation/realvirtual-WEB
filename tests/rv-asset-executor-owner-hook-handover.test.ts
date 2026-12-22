// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2621 section 9, case 3 — the REAL editor handover (Codex review of
 * 8060881e5, MEDIUM): a real SceneStore hands its living document to the asset
 * editor, the editor tree is the scene's bake loaded as an authoring model, the
 * composite `[rename Cell_A→Cell_X, rename Cell_B→Cell_A, setField Cell_A/Slide]`
 * runs in the editor projection, and the STAMP is checked before the export —
 * a check of the saved value alone would not discriminate, because in the
 * editor projection the edit also lands in the reference's `AssetOverrides`
 * inside the authored bytes. Then the way back exactly as production does it
 * (`returnBoundScene`): export, `handover.release({ authoredBytes })`, projection
 * back to scene, reproject; the renames survive in the scene tree, and the
 * scene log, folded with A removed, keeps B's TargetSpeed 900.
 *
 * plan-2624 (9.10): remove -> save -> reopen is now part of this test. It was
 * left out because after any handback a field edit made in the bound editor
 * broke the next scene save (NodeNotFoundError on the editor's `AuxScene/...`
 * path); with the editor return recorded as the base-switch op `editorReturn`
 * the save folds only the ops after it.
 *
 * The chain mirrors the Private binder (`editor-document-open.ts`:
 * `bindSceneDocument`, `loadSceneProjection`, `returnBoundScene`), built from the
 * same core pieces — `AssetDocument` adopt, `recomposeProjection`,
 * `loadAuthoringModel`, `exportAssetGlb`. Template for the handover with
 * authored bytes: `sim-step-hz-bound-editor.test.ts`.
 *
 * RED on 5336e28bc: there the unified executor announced all three children
 * before the composite ran, so the edit was stamped with A.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Group, type Object3D } from 'three';

import type { RvOp, RvPrimitiveOp } from '../src/core/ops/rv-unified-ops';
import { makeAssetComposite } from '../src/core/ops/rv-unified-ops';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { materialise, placementOwnerOf } from '../src/core/hmi/scene/rv-scene-edits';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RV_NODE_ID_KEY } from '../src/core/engine/rv-node-id';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { recomposeProjection } from '../src/core/ops/rv-document-projection';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  bootRealLoaderViewer, findByName, innerDataUrl, referenceNode, type Booted,
} from './helpers/nested-placement-fixture';

const h = vi.hoisted(() => ({
  real: null as unknown,
  bodies: new Map<string, Uint8Array>(),
  revision: 0,
}));

// As in placement-remove-save-roundtrip.test.ts: the singleton answers the real store under test.
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => h.real,
}));

// The OPFS draft-body store in memory.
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

const DOC_ID = 'doc_layout_2621';
const DOC_PATH = 'scenes/Layout.glb';
const CELL_A = 'plc-cell-a';
const CELL_B = 'plc-cell-b';

/** The node of the live tree whose rv extras carry `NodeId === id`. */
function nodeById(root: Object3D, id: string): Object3D | null {
  let hit: Object3D | null = null;
  root.traverse((n) => { if (!hit && (n.userData.realvirtual as Record<string, unknown> | undefined)?.[RV_NODE_ID_KEY] === id) hit = n; });
  return hit;
}

describe('plan-2621 section 9 case 3 — real SceneStore handover to the asset editor', { timeout: 90_000 }, () => {
  let innerUrl = '';
  let docBytes: ArrayBuffer;
  let booted: Booted | null = null;
  let store: SceneStore | null = null;
  let project: FakeDocumentProject | null = null;
  let previousStore: SceneStore | null = null;
  let bound: AssetDocument | null = null;
  let urlBefore = '';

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
    bound?.dispose();
    bound = null;
    h.real = null;
    store?.dispose();
    store = null;
    if (previousStore) setSceneStore(previousStore);
    previousStore = null;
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

  /** The scene on a real SceneStore, then bound into the editor exactly as `bindSceneDocument` does it. */
  async function bootBound() {
    booted = await bootRealLoaderViewer();
    const viewer = booted.h.viewer;
    const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
    const planner = new LayoutPlannerPlugin();
    viewer.use(planner);
    project = installFakeDocumentProject({
      documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Layout', section: 'scenes' } as never],
      files: { [DOC_PATH]: new Uint8Array(docBytes.slice(0)) },
    });
    const s = new SceneStore(viewer);
    store = s;
    previousStore = getSceneStore();
    setSceneStore(s);
    h.real = s;
    await s.openDocument(DOC_ID, { updateUrl: false });
    await viewer.whenSceneReady();

    // Bind: adopt the living document, project it onto asset; the editor tree is
    // the scene's bake loaded as an authoring model (`loadSceneProjection`).
    const handover = s.beginProjectionHandover();
    expect(handover, 'the store hands its document over').not.toBeNull();
    const doc = new AssetDocument(viewer, { id: 'asset_2621_bound', name: 'Layout', base: handover!.base, adopt: handover!.document });
    bound = doc;
    const loadProjection = async (): Promise<void> => {
      const bytes = await handover!.bakeBytes();
      if (!bytes) throw new Error('no bake');
      const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'model/gltf-binary' }));
      try {
        const joined = await loadAuthoringModel(viewer as never, url, { preserveDocumentOpen: true, identity: { label: 'Layout' }, keepBaked: true });
        expect(joined.ok, 'the authoring load joined its placements').toBe(true);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    doc.setReprojectTree(async () => { await loadProjection(); return {}; });
    const exportAuthored = (): Promise<ArrayBuffer> =>
      exportAssetGlb(viewer.currentModelRoot!, 'Layout', undefined, undefined, { registry: viewer.registry ?? null });
    handover!.setAuthoredSource(exportAuthored);
    const projected = await recomposeProjection({ doc: handover!.document, projection: 'asset', reload: loadProjection, label: 'Layout' });
    expect(projected.status).toBe('ok');
    expect(handover!.document.mode).toBe('asset');
    await viewer.whenSceneReady();

    /** The way back, as `returnBoundScene`: export, release with the authored bytes, scene projection, reproject. */
    const handBack = async (): Promise<void> => {
      const authored = await exportAuthored();
      doc.dispose();
      bound = null;
      handover!.release({ authoredBytes: authored });
      const back = await recomposeProjection({
        doc: handover!.document, projection: 'scene', replay: 'none', label: 'Layout',
        reload: () => s.reprojectFromBaseBytes(),
      });
      expect(back.status).toBe('ok');
      expect(s.document.mode).toBe('scene');
      await viewer.whenSceneReady();
    };
    return { viewer, store: s, document: handover!.document, handBack, planner };
  }

  const assetOp = <T extends Record<string, unknown>>(body: T) => ({ ...assetOpHeader(), ...body }) as never;

  it('bind, [rename A away, rename B to A\'s name, edit inside]: stamp B before the export; hand back: the scene log keeps B\'s 900 when A is removed', async () => {
    const { viewer, store: s, document, handBack, planner } = await bootBound();
    const editorRoot = viewer.currentModelRoot!;
    const reg = viewer.registry!;
    const cellA = nodeById(editorRoot, CELL_A);
    const cellB = nodeById(editorRoot, CELL_B);
    expect(cellA, 'A is in the editor tree').not.toBeNull();
    expect(cellB, 'B is in the editor tree').not.toBeNull();
    expect(cellA!.userData._layoutId, 'the editor tree knows A as a planner record').toBe(CELL_A);
    expect(cellB!.userData._layoutId, 'the editor tree knows B as a planner record').toBe(CELL_B);
    const pathA = reg.getPathForNode(cellA!)!;
    const pathB = reg.getPathForNode(cellB!)!;
    const slideB = findByName(cellB!, 'Slide');
    expect(slideB, 'B\'s content is materialised in the editor').not.toBeNull();
    const parent = pathA.slice(0, pathA.lastIndexOf('/'));

    // The composite, in the editor projection, through the shared document.
    await document.applyOp(makeAssetComposite('Swap and edit', [
      assetOp({ kind: 'renameNode', nodePath: pathA, name: 'Cell_X', prevName: 'Cell_A' }),
      assetOp({ kind: 'renameNode', nodePath: pathB, name: 'Cell_A', prevName: 'Cell_B' }),
      assetOp({ kind: 'setField', nodePath: `${parent}/Cell_A/Slide`, componentType: 'Drive', fieldName: 'TargetSpeed', value: 900, prev: 200 }),
    ]) as never);
    expect(reg.getNodeExact(`${parent}/Cell_A/Slide`), 'precondition: the edited path is B\'s Slide').toBe(slideB);

    // The stamp BEFORE the export — the discriminating check.
    const entry = document.ops[document.ops.length - 1] as RvOp;
    const owners = (entry.kind === 'composite' ? entry.ops : [entry]).map((c: RvPrimitiveOp) => placementOwnerOf(c));
    expect(owners, 'each child stamped with the placement that held its path when it ran').toEqual([CELL_A, CELL_B, CELL_B]);

    await handBack();
    // The scene tree after the handback: the renames survived (A as Cell_X, B as Cell_A).
    const sceneA = nodeById(viewer.currentModelRoot!, CELL_A);
    const sceneB = nodeById(viewer.currentModelRoot!, CELL_B);
    expect(sceneA && viewer.registry!.getPathForNode(sceneA)).toMatch(/(^|\/)Layout\/Cell_X$/);
    expect(sceneB && viewer.registry!.getPathForNode(sceneB)).toMatch(/(^|\/)Layout\/Cell_A$/);

    // The scene log carries the stamp the editor captured: A's removal leaves B's edit in place.
    const m = materialise([...s.document.ops, { ...assetOpHeader(), kind: 'removePlacement', placementId: CELL_A, placement: { id: CELL_A } } as unknown as RvOp]);
    expect(Object.values(m.overlay.nodes), 'B keeps TargetSpeed 900 after A is removed').toContainEqual({ Drive: { TargetSpeed: 900 } });
    // plan-2624 (9.10): remove A -> save -> reopen. Before the editor return was the
    // base-switch op editorReturn, the save threw NodeNotFoundError: the editor records its edit
    // at AuxScene/Layout/..., while the reprojected scene tree has Layout/... (run
    // 20261203-214202-2621-handover-diag3). With the marker the save folds only the ops
    // after it — here the removal, by NodeId.
    const recordA = planner.store.getSnapshot().placed.find((p) => p.id === CELL_A);
    expect(recordA, 'A is a planner record in the scene').toBeTruthy();
    await s.applyOp({ ...assetOpHeader(), kind: 'removePlacement', placementId: CELL_A, placement: recordA } as never);
    await viewer.whenSceneReady();
    expect(await s.save()).toBe('saved');
    await s.openDocument(DOC_ID, { updateUrl: false });
    await viewer.whenSceneReady();
    expect(nodeById(viewer.currentModelRoot!, CELL_A), 'A is gone from the reopened file').toBeNull();
    const reopenedB = nodeById(viewer.currentModelRoot!, CELL_B);
    expect(reopenedB && viewer.registry!.getPathForNode(reopenedB)).toMatch(/(^|\/)Layout\/Cell_A$/);
    const slide = findByName(reopenedB!, 'Slide');
    expect((slide?.userData.realvirtual as { Drive?: { TargetSpeed?: unknown } } | undefined)?.Drive?.TargetSpeed, 'B keeps 900 after the reopen').toBe(900);
  });
});
