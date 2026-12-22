// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a-fix, review M3 — `scene.setFixedTimeStepHz` on a STANDALONE
 * asset-editor document (an asset opened on its own, not the scene projected into the
 * editor). The edit is one step in THAT document's history (commands-mcp 3), undo /
 * redo restore the live root, and the editor save writes it into the asset's own GLB —
 * through the command, not by writing the block directly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { parseGlbChunks, ensureDefaultSceneExtras, rebuildGlbWithJson, defaultSceneExtras } from '../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { saveDocument, forgetSavedRevisions } from '../src/core/editor/rv-save-document';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({ getBackend: () => backend, getProject: () => ({ id: 'step-project', documents: [] }) }),
}));

const writes: Uint8Array[] = [];
const backend = {
  kind: 'browser', id: 'step-backend', writable: true, isActive: true,
  async readDocument() { return null; },
  async listDocuments() { return []; },
  async writeDocument(_ref: unknown, bytes: Uint8Array) { writes.push(bytes); return { revision: `r${writes.length}` }; },
};

const material = new MeshStandardMaterial({ color: 0x445566 });

async function assetBytes(): Promise<Uint8Array> {
  const plant = new Group();
  plant.name = 'Cell';
  const part = new Mesh(new BoxGeometry(1, 1, 1), material);
  part.name = 'Part';
  plant.add(part);
  const chunks = parseGlbChunks(new Uint8Array(await objectToGlb(plant)));
  const extras = ensureDefaultSceneExtras(chunks.json as Record<string, unknown>);
  ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { gridSizeMm: 500 };
  return rebuildGlbWithJson(chunks);
}

async function load(bytes: Uint8Array): Promise<LoadResult> {
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return loadGLB('cell.glb', new Scene(), { data, preserveHierarchy: true, loadKinematicsSidecar: false });
}

function storedBlock(glb: Uint8Array): Record<string, unknown> | undefined {
  const rv = defaultSceneExtras(parseGlbChunks(glb).json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;

beforeEach(() => {
  writes.length = 0;
  forgetSavedRevisions();
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext();
});

afterEach(() => {
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
});

describe('scene.setFixedTimeStepHz on a standalone asset-editor document (review M3)', () => {
  it('command → undo / redo → save → reload, in the asset document\'s own history', async () => {
    const loaded = await load(await assetBytes());
    const scene = new Scene();
    scene.add(loaded.root);
    const viewer = {
      holdRendering: () => () => {},
      scene, currentModelRoot: loaded.root, registry: loaded.registry, lastLoadResult: loaded,
      modes: { activeMode: 'editor' }, loop: new SimulationLoop(), simTime: 0,
      selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
      signalStore: null, drives: [], transportManager: null,
      emit() {}, on: () => () => {}, getPlugin: () => undefined,
      markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
    } as unknown as RVViewer;
    const asset = scratchAssetDocument(viewer, 'Cell');
    setActiveAssetContext({ viewer, doc: asset });
    // The HMI scene behind the editor is ANOTHER document; it must receive nothing.
    const sceneDoc = new RvDocument({ id: 'behind', name: 'Hall', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
    setSceneStore({ document: sceneDoc, acceptsOps: true, applyOp: sceneDoc.applyOp.bind(sceneDoc), subscribe: () => () => {} } as unknown as SceneStore);

    const registry = new CommandRegistry();
    ensureSceneSettingsCommandsRegistered(registry);
    const r = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer });
    expect(r).toMatchObject({ ok: true, value: { hz: 250, previousHz: null, changed: true } });
    expect(asset.document.opCount).toBe(1);
    expect(sceneDoc.opCount).toBe(0);
    expect(getSceneSettings(loaded.root)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 250 });

    await asset.undo();
    expect(storedSimStepHz(loaded.root)).toBeUndefined();
    expect(getSceneSettings(loaded.root)).toMatchObject({ gridSizeMm: 500 });
    await asset.redo();
    expect(storedSimStepHz(loaded.root)).toBe(250);

    const saved = await saveDocument(viewer, asset);
    expect(saved.kind).toBe('saved');
    const bytes = writes.at(-1)!;
    expect(storedBlock(bytes)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 250 });
    const reloaded = await load(bytes);
    expect(getSceneSettings(reloaded.root)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 250 });

    // On top of the saved file: 1000, then 500, the 500 taken back → the save writes 1000.
    const a = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 1000 }, { origin: 'ui', viewer });
    expect(a).toMatchObject({ ok: true, value: { hz: 1000, previousHz: 250, changed: true } });
    const b = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 500 }, { origin: 'ui', viewer });
    expect(b).toMatchObject({ ok: true, value: { hz: 500, previousHz: 1000, changed: true } });
    await asset.undo();
    expect(storedSimStepHz(loaded.root)).toBe(1000);
    expect((await saveDocument(viewer, asset)).kind).toBe('saved');
    const undone = writes.at(-1)!;
    expect(storedBlock(undone)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 1000 });
    expect(storedSimStepHz((await load(undone)).root)).toBe(1000);
    expect(sceneDoc.opCount).toBe(0);
  });
});
