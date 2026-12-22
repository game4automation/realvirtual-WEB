// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a-fix-2, re-review R2 — draft recovery of the simulation step.
 *
 * The body slot holds the bytes of a PREFIX of the log (250 Hz baked in) and the
 * recovered tail carries `setSceneSetting 500 (prev = 250)`. `materialise()` folds the
 * tail into `sceneSettings`, but `RVViewer._loadSceneInner()` never wrote that patch
 * onto the main root: root 250, log 500, and the next command read 250 as its undo
 * predecessor (node-identity 12, commands-mcp 3). The real viewer's `loadScene` now
 * writes the patch onto the root before the running step is initialised from it.
 *
 * Drives the store's recovery branch (`_loadIntoWorkspace`, `resolved.fromGlb` + an
 * `ops` verdict) into the REAL `RVViewer.loadScene`, then command → undo → save → reload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { parseGlbChunks, ensureDefaultSceneExtras, rebuildGlbWithJson, defaultSceneExtras } from '../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async (original) => {
  const actual = await original<typeof import('../src/core/hmi/scene/rv-scene-glb-io')>();
  return { ...actual, resolveSceneOpen: vi.fn(actual.resolveSceneOpen) };
});
import * as sceneGlbIo from '../src/core/hmi/scene/rv-scene-glb-io';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { makeDraftScene, type RvScene } from '../src/core/hmi/scene/rv-scene-types';
import type { SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

const material = new MeshStandardMaterial({ color: 0x445566 });

/** The body slot: a plant whose bake already holds 250 Hz (the log's prefix). */
async function bodyBytes(): Promise<Uint8Array> {
  const plant = new Group();
  plant.name = 'Plant';
  const floor = new Mesh(new BoxGeometry(1, 1, 1), material);
  floor.name = 'Floor';
  plant.add(floor);
  const chunks = parseGlbChunks(new Uint8Array(await objectToGlb(plant)));
  const extras = ensureDefaultSceneExtras(chunks.json as Record<string, unknown>);
  ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { gridSizeMm: 500, fixedTimeStepHz: 250 };
  return rebuildGlbWithJson(chunks);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function storedBlock(glb: Uint8Array): Record<string, unknown> | undefined {
  const rv = defaultSceneExtras(parseGlbChunks(glb).json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

async function reloadedHz(glb: Uint8Array): Promise<unknown> {
  const loaded = await loadGLB('plant.glb', new Scene(), { data: toArrayBuffer(glb), preserveHierarchy: true, loadKinematicsSidecar: false });
  return storedSimStepHz(loaded.root);
}

let handle: TestViewerHandle | null = null;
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
  handle?.dispose();
  handle = null;
});

describe('R2 — a recovered setSceneSetting tail reaches the main root (node-identity 12)', () => {
  it('body 250 + tail 500 (prev 250) → root 500 → command → undo → save → reload', async () => {
    handle = await createTestViewer('webgl');
    const viewer = handle.viewer;
    const body = await bodyBytes();
    const tailOp: SetSceneSettingOp = {
      id: 'op_tail_500', ts: 1, schemaV: 1, kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: 500, prev: 250,
    };

    const store = new SceneStore(viewer);
    const internals = store as unknown as {
      _loadIntoWorkspace(scene: RvScene, saved: RvScene | null): Promise<void>;
      _planDocumentRecovery(scene: RvScene, saved: RvScene | null): Promise<unknown>;
      _ensureBaseBytes(): Promise<ArrayBuffer | null>;
      _bakeCurrent(): Promise<Uint8Array | null>;
    };
    try {
      const scene = makeDraftScene({ kind: 'builtin', url: 'https://example.invalid/plant.glb', label: 'Plant' }, 'Plant');
      // The one recovery truth answered "ops": the body is a valid cache, the tail replays.
      vi.spyOn(internals, '_planDocumentRecovery').mockResolvedValue({
        truth: 'ops', cache: 'valid', tail: [tailOp], unreinstated: 0, record: null,
      });
      vi.mocked(sceneGlbIo.resolveSceneOpen).mockResolvedValueOnce({
        scene: { ...scene, base: { kind: 'builtin', url: 'blob:recovered-body', label: 'Plant' }, edits: { ops: [], settings: { ...scene.edits.settings } } },
        fromGlb: true,
        data: toArrayBuffer(body),
      });
      vi.spyOn(internals, '_ensureBaseBytes').mockResolvedValue(toArrayBuffer(body));
      await internals._loadIntoWorkspace(scene, null);
      setSceneStore(store);

      // Root == log, and the running step is initialised from it.
      expect(store.document.ops.map((o) => (o as SetSceneSettingOp).value)).toEqual([500]);
      expect(storedSimStepHz(viewer.currentModelRoot), 'root == recovered log').toBe(500);
      expect(viewer.loop.fixedTimeStepHz).toBe(500);

      // The next command reads 500 as its predecessor.
      const commands = new CommandRegistry();
      ensureSceneSettingsCommandsRegistered(commands);
      const r = await commands.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 1000 }, { origin: 'ui', viewer });
      expect(r).toMatchObject({ ok: true, value: { hz: 1000, previousHz: 500, changed: true } });
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(1000);

      // Undo → 500; the save writes 500, a reload reads 500.
      await store.document.undo();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(500);
      const saved = (await internals._bakeCurrent())!;
      expect(storedBlock(saved)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 500 });
      expect(await reloadedHz(saved)).toBe(500);

      // Undo of the recovered op itself → 250, the body's own value, saved as such.
      await store.document.undo();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);
      const undone = (await internals._bakeCurrent())!;
      expect(storedBlock(undone)?.fixedTimeStepHz).toBe(250);
      expect(await reloadedHz(undone)).toBe(250);
    } finally {
      store.dispose();
    }
  });
});
