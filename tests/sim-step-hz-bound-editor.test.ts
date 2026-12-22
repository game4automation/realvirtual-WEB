// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a-fix-2, re-review R1 — the simulation step in the BOUND editor (the
 * scene's living document projected into the editor, plan-711).
 *
 * 250 → 500 → undo used to route `setSceneSetting` through `undoViaRecompose()`: the
 * reload baked the full log (500 still in it) and the asset replay filtered setting ops,
 * so the root said 500 while the log said 250 (node-identity 12, commands-mcp 3). The op
 * writes the main model root through the scene executor in either projection, so it is
 * applied and inverted directly in the editor projection — through the real bound
 * `AssetDocument.undo()`, a following command, redo, an editor save, the handback and a
 * reload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { parseGlbChunks, defaultSceneExtras } from '../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext, sceneDocumentBase, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import type { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { describeRvOp, type RvOp } from '../src/core/ops/rv-unified-ops';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { isProjectedInto, needsRecomposeToUndo } from '../src/core/ops/rv-document-projection';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

const material = new MeshStandardMaterial({ color: 0x445566 });

function buildPlant(): Group {
  const plant = new Group();
  plant.name = 'Plant';
  const floor = new Mesh(new BoxGeometry(1, 1, 1), material);
  floor.name = 'Floor';
  plant.add(floor);
  return plant;
}

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  return bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    : bytes.slice(0);
}

async function load(bytes: ArrayBuffer | Uint8Array): Promise<LoadResult> {
  return loadGLB('plant.glb', new Scene(), { data: toArrayBuffer(bytes), preserveHierarchy: true, loadKinematicsSidecar: false });
}

function storedBlock(glb: ArrayBuffer | Uint8Array): Record<string, unknown> | undefined {
  const json = parseGlbChunks(glb instanceof Uint8Array ? glb : new Uint8Array(glb)).json;
  const rv = defaultSceneExtras(json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

const hzOf = (ops: readonly RvOp[]): Array<[number | null, number | null]> =>
  ops.map((op) => {
    if (op.kind !== 'setSceneSetting' || op.field !== 'fixedTimeStepHz') {
      throw new Error('Expected a fixedTimeStepHz scene-setting op');
    }
    return [op.value, op.prev];
  });

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;

beforeEach(async () => {
  await __clearDraftStoresForTests();
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext();
  setActiveAssetContext(null);
});

afterEach(() => {
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
  vi.restoreAllMocks();
});

describe('R1 — setSceneSetting in the bound editor: root == log (node-identity 12)', () => {
  it('the op is projected into BOTH projections, so its undo never needs a recompose', () => {
    const op: SetSceneSettingOp = {
      id: 'op_r1', ts: 0, schemaV: 1, kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: 500, prev: 250,
    };
    expect(isProjectedInto(op, 'scene')).toBe(true);
    expect(isProjectedInto(op, 'asset')).toBe(true);
    expect(needsRecomposeToUndo(op, 'asset')).toBe(false);
    // A placement stays a scene-only op (its undo in the editor still re-projects).
    expect(isProjectedInto({
      id: 'op_p', ts: 0, schemaV: 1, kind: 'removePlacement',
      placement: { id: 'p', label: 'P' },
    } as never, 'asset')).toBe(false);
    // A composite is judged by its OTHER children: with an asset op it is the editor's,
    // with a placement op it still is not.
    const setField = {
      id: 'op_f', ts: 0, schemaV: 1, kind: 'setField', nodePath: 'Plant/Floor', componentType: 'Drive', fieldName: 'TargetSpeed', value: 1, prev: 0,
    };
    const deleteNode = { id: 'op_d', ts: 0, schemaV: 1, kind: 'deleteNode', nodePath: 'Plant/Floor' };
    const placement = { id: 'op_p2', ts: 0, schemaV: 1, kind: 'removePlacement', placement: { id: 'p', label: 'P' } };
    const composite = (ops: unknown[]) => ({ id: 'op_c', ts: 0, schemaV: 1, kind: 'composite', label: 'c', ops }) as never;
    expect(isProjectedInto(composite([op, setField, deleteNode]), 'asset')).toBe(true);
    expect(isProjectedInto(composite([op, placement]), 'asset')).toBe(false);
    expect(isProjectedInto(composite([op, placement]), 'scene')).toBe(true);
    expect(isProjectedInto(composite([op, deleteNode]), 'scene')).toBe(false);
  });

  it('250 → (bind) → 500 → undo → command → undo → redo → editor save → handback → reload', async () => {
    const fileBytes = await objectToGlb(buildPlant());
    expect(storedBlock(fileBytes)?.fixedTimeStepHz).toBeUndefined();

    let activeMode = 'hmi';
    const viewer = {
      currentModelRoot: null as Group | null, registry: null as NodeRegistry | null,
      lastLoadResult: null as LoadResult | null, currentModelScope: null, currentModelUrl: null,
      scene: new Scene(),
      modes: { get activeMode() { return activeMode; } },
      loop: new SimulationLoop(), simTime: 0,
      getPlugin: () => undefined, on: () => () => {}, emit: () => {},
      selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
      signalStore: null, drives: [], transportManager: null,
      holdRendering: () => () => {},
      markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
      loadScene: vi.fn(),
    };
    const show = async (bytes: ArrayBuffer | Uint8Array): Promise<void> => {
      const loaded = await load(bytes);
      viewer.currentModelRoot = loaded.root as Group;
      viewer.registry = loaded.registry;
      viewer.lastLoadResult = loaded;
    };
    const store = new SceneStore(viewer as unknown as RVViewer);
    const internals = store as unknown as Record<string, unknown> & {
      _adoptFromLoadedGlb(opts?: { persistCamera?: boolean }): void;
      _baseBytes: { key: string; bytes: ArrayBuffer } | null;
    };
    const commands = new CommandRegistry();
    ensureSceneSettingsCommandsRegistered(commands);
    const run = (hz: number) => commands.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz }, { origin: 'ui', viewer: viewer as unknown as RVViewer });
    let bound: AssetDocument | null = null;
    try {
      internals._workspace = { id: 'cell', name: 'Cell', base: { kind: 'empty' }, transient: true };
      internals._baseBytes = { key: 'empty', bytes: toArrayBuffer(fileBytes) };
      const seams = store as unknown as {
        _ensureBaseBytes(): Promise<ArrayBuffer | null>;
        _installBodyUrl(bytes: Uint8Array): string;
      };
      // plan-2624: like the real one, the base is the last marker's bytes once the log holds one.
      const baseSwitchOf = (): { effectiveBase(): Promise<ArrayBuffer | null> } | null | undefined =>
        (store as unknown as { _baseSwitch?: { effectiveBase(): Promise<ArrayBuffer | null> } | null })._baseSwitch;
      vi.spyOn(seams, '_ensureBaseBytes').mockImplementation(async () =>
        (store.document.ops.some((op) => op.kind === 'editorReturn') ? await baseSwitchOf()?.effectiveBase() : null) ?? internals._baseBytes!.bytes);
      let installed: Uint8Array | null = null;
      vi.spyOn(seams, '_installBodyUrl').mockImplementation((bytes) => { installed = bytes; return 'blob:projection'; });
      viewer.loadScene.mockImplementation(async () => { await show(installed!); });
      vi.spyOn(store, 'documentIdentity').mockReturnValue(sceneDocumentBase('scene_1', 'Cell'));
      await show(fileBytes);
      internals._adoptFromLoadedGlb({ persistCamera: false });
      setSceneStore(store);

      // Scene projection: 250.
      expect(await run(250)).toMatchObject({ ok: true, value: { hz: 250, previousHz: null, changed: true } });

      // Bind, exactly like `AssetEditorPlugin._bindSceneDocument`: the editor tree is the
      // scene's bake, the reprojection reloads it, the save exports the authored tree.
      const handover = store.beginProjectionHandover()!;
      expect(handover).not.toBeNull();
      bound = new AssetDocument(viewer as unknown as RVViewer, {
        id: 'asset_bound', name: 'Cell', base: handover.base, adopt: handover.document,
      });
      const reproject = vi.fn(async () => { await show((await handover.bakeBytes())!); });
      bound.setReprojectTree(reproject);
      // The production exporter (`_bindSceneDocument`): the root's extras become the scene's.
      const exportAuthored = (): Promise<ArrayBuffer> => exportAssetGlb(viewer.currentModelRoot!, 'Cell', undefined, undefined, { registry: viewer.registry });
      handover.setAuthoredSource(exportAuthored);
      await show((await handover.bakeBytes())!);
      activeMode = 'editor';
      setActiveAssetContext({ viewer: viewer as unknown as RVViewer, doc: bound });
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);

      // 500 in the editor, then undo through the REAL bound facade.
      expect(await run(500)).toMatchObject({ ok: true, value: { hz: 500, previousHz: 250, changed: true } });
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(500);
      await bound.undo();
      expect(hzOf(store.document.ops)).toEqual([[250, null]]);
      expect(storedSimStepHz(viewer.currentModelRoot), 'root == log after the bound undo').toBe(250);
      expect(reproject).not.toHaveBeenCalled();

      // A following command reads the right predecessor.
      expect(await run(1000)).toMatchObject({ ok: true, value: { hz: 1000, previousHz: 250, changed: true } });
      expect(hzOf(store.document.ops)).toEqual([[250, null], [1000, 250]]);
      await bound.undo();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);
      await bound.redo();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(1000);
      expect(hzOf(store.document.ops)).toEqual([[250, null], [1000, 250]]);

      // Editor save (the bound branch writes the authored tree + the log's settings).
      const saved = await store.exportSceneGlb();
      expect(storedBlock(saved)?.fixedTimeStepHz).toBe(1000);
      expect(storedSimStepHz((await load(saved)).root)).toBe(1000);

      // An undo in the editor and a save: the file says 250, never the undone 1000.
      await bound.undo();
      const savedUndone = await store.exportSceneGlb();
      expect(storedBlock(savedUndone)?.fixedTimeStepHz).toBe(250);
      await bound.redo();

      // Handback: the authored export becomes the base, the scene re-projects from it.
      const authored = await exportAuthored();
      bound.dispose();
      bound = null;
      setActiveAssetContext(null);
      activeMode = 'hmi';
      handover.release({ authoredBytes: authored });
      // plan-2624: the return lands as the "Return from editor" marker through the
      // document's queue (the binder's recompose queues behind it the same way).
      await store.document.runExclusive(async () => {});
      store.document.setProjection('scene');
      await store.reprojectFromBaseBytes();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(1000);

      // plan-2624: the return is its own undo step. What the view shows right after
      // it is the known refold gap (plan-2624 D11, LOP #704) and not asserted here;
      // the log is: the marker left, the 1000 op is the top entry again.
      expect(describeRvOp(store.document.ops[store.document.ops.length - 1])).toBe('Return from editor');
      await store.document.undo();
      expect(store.document.ops.some((op) => op.kind === 'editorReturn')).toBe(false);
      expect(hzOf(store.document.ops)).toEqual([[250, null], [1000, 250]]);

      // Undo in the scene projection → 250, save → reload: 250.
      await store.document.undo();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);
      const back = await store.exportSceneGlb();
      expect(storedBlock(back)?.fixedTimeStepHz).toBe(250);
      expect(storedSimStepHz((await load(back)).root)).toBe(250);
    } finally {
      bound?.dispose();
      store.dispose();
    }
  });
});
