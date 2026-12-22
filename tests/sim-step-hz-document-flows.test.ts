// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a-fix — the simulation step as a DOCUMENT edit, through the real
 * document machinery (review B1, B2 and the setFields guard).
 *
 *  - B1 (node-identity 12): field absent → set 250 → editor round trip (the scene is
 *    re-projected from the editor's export, which already holds 250) → undo → save →
 *    reload: the file has NO step. The base the op log is folded onto stays the file's
 *    own value; an op result never becomes the base.
 *  - B2 (node-identity 12, commands-mcp 3): two calls in flight (250, 500) on the real
 *    `RvDocument` queue record the right predecessors; undo goes back to 250, then to
 *    absent.
 *  - guard: `component.setFields` refuses every other `SceneSettings` root field with
 *    its owner-command or block reason (also used by the inspector overlay), and writes nothing.
 */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { parseGlbChunks, defaultSceneExtras } from '../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND, SET_PHYSICS_ENABLED_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { viewerSceneStores } from '../src/core/rv-viewer-scene-stores';
import { sceneSettingsBeforeOps, type SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { fieldWriteRefusalOf } from '../src/core/engine/rv-component-registry';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';

const material = new MeshStandardMaterial({ color: 0x445566 });

function buildPlant(): Group {
  const plant = new Group();
  plant.name = 'Plant';
  const floor = new Mesh(new BoxGeometry(1, 1, 1), material);
  floor.name = 'Floor';
  floor.userData.realvirtual = { Conveyor: { Speed: 100 } };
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

/** The raw `SceneSettings` block of a GLB, or undefined. */
function storedBlock(glb: ArrayBuffer | Uint8Array): Record<string, unknown> | undefined {
  const json = parseGlbChunks(glb instanceof Uint8Array ? glb : new Uint8Array(glb)).json;
  const rv = defaultSceneExtras(json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;
let registry: CommandRegistry;

beforeEach(() => {
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext();
  setActiveAssetContext(null);
  registry = new CommandRegistry();
  ensureSceneSettingsCommandsRegistered(registry);
});

afterEach(() => {
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
  vi.restoreAllMocks();
});

describe('B1 — an undo after an editor round trip is saved as undone (node-identity 12)', () => {
  it('field absent → 250 → editor round trip → undo → save → reload: no step in the file', async () => {
    const fileBytes = await objectToGlb(buildPlant());
    expect(storedBlock(fileBytes)?.fixedTimeStepHz).toBeUndefined();

    // A real SceneStore over a viewer that loads GLB bytes like the real one does.
    const viewer = {
      currentModelRoot: null as Group | null, registry: null as NodeRegistry | null,
      lastLoadResult: null as LoadResult | null, currentModelScope: null, currentModelUrl: null,
      modes: { activeMode: 'hmi' }, loop: new SimulationLoop(), simTime: 0,
      getPlugin: () => undefined, on: () => () => {}, emit: () => {},
      selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
      signalStore: null, drives: [], transportManager: null,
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
      _bakeCurrent(): Promise<Uint8Array | null>;
      _baseBytes: { key: string; bytes: ArrayBuffer } | null;
    };
    try {
      // Open: the file is the base, the store adopts its (absent) step.
      internals._workspace = { id: 'cell', name: 'Cell', base: { kind: 'empty' }, transient: true };
      internals._baseBytes = { key: 'empty', bytes: toArrayBuffer(fileBytes) };
      const seams = store as unknown as {
        _ensureBaseBytes(): Promise<ArrayBuffer | null>;
        _installBodyUrl(bytes: Uint8Array): string;
      };
      vi.spyOn(seams, '_ensureBaseBytes').mockImplementation(async () => internals._baseBytes!.bytes);
      let installed: Uint8Array | null = null;
      vi.spyOn(seams, '_installBodyUrl').mockImplementation((bytes) => { installed = bytes; return 'blob:projection'; });
      viewer.loadScene.mockImplementation(async () => { await show(installed!); });
      await show(fileBytes);
      internals._adoptFromLoadedGlb({ persistCamera: false });
      setSceneStore(store);

      // Set 250 through the command: one op in the store's history.
      const set = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'ui', viewer: viewer as unknown as RVViewer });
      expect(set).toMatchObject({ ok: true, value: { hz: 250, previousHz: null, changed: true } });
      expect(store.document.opCount).toBe(1);
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);

      // Editor round trip: the editor's export (the bake, which holds 250) comes back
      // as the base bytes, and the scene is re-projected from them.
      const exported = await internals._bakeCurrent();
      expect(storedBlock(exported!)?.fixedTimeStepHz).toBe(250);
      store.adoptProjectedBaseBytes(toArrayBuffer(exported!));
      await store.reprojectFromBaseBytes();
      expect(storedSimStepHz(viewer.currentModelRoot)).toBe(250);
      expect(store.document.opCount).toBe(1);

      // Undo, then save and reload: the file has no opinion again.
      await store.document.undo();
      expect(store.document.opCount).toBe(0);
      expect(storedSimStepHz(viewer.currentModelRoot)).toBeUndefined();
      const saved = await internals._bakeCurrent();
      expect(storedBlock(saved!) ?? {}).not.toHaveProperty('fixedTimeStepHz');
      const reloaded = await load(saved!);
      expect(storedSimStepHz(reloaded.root)).toBeUndefined();

      // Redo is saved as 250 again.
      await store.document.redo();
      const redone = await internals._bakeCurrent();
      expect(storedBlock(redone!)?.fixedTimeStepHz).toBe(250);
    } finally {
      store.dispose();
    }
  });

  it('the base of a touched field is the prev of the first op, never a later one', () => {
    const op = (value: number | null, prev: number | null): SetSceneSettingOp => ({
      id: `op_${value}_${prev}`, ts: 0, schemaV: 1, kind: 'setSceneSetting', field: 'fixedTimeStepHz', value, prev,
    });
    expect(sceneSettingsBeforeOps([])).toEqual({});
    expect(sceneSettingsBeforeOps([op(250, null), op(500, 250)])).toEqual({ fixedTimeStepHz: null });
    expect(sceneSettingsBeforeOps([op(1000, 100), op(null, 1000)])).toEqual({ fixedTimeStepHz: 100 });
  });
});

/** A scene document over a live root, wired like `scene-step-command.test.ts`. */
function sceneRig() {
  const root = new Group();
  root.name = 'Plant';
  root.userData.realvirtual = { SceneSettings: { gridSizeMm: 500, physicsEnabled: true } };
  const nodes = new NodeRegistry();
  nodes.registerNode('Plant', root);
  const viewer = {
    registry: nodes, currentModelRoot: root, modes: { activeMode: 'hmi' }, loop: new SimulationLoop(), simTime: 0,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    getPlugin: () => undefined, on: () => () => {}, emit: vi.fn(),
    signalStore: null, drives: [], transportManager: null,
  } as unknown as RVViewer & { loop: SimulationLoop };
  const doc = new RvDocument({ id: 'step-flows', name: 'Plant', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  const fake = {
    document: doc, acceptsOps: true, applyOp: doc.applyOp.bind(doc), subscribe: () => () => {},
    withTransaction: (label: string, fn: () => Promise<void>) => doc.withTransaction(label, fn),
    isTransient: () => false,
  } as unknown as SceneStore;
  setSceneStore(fake);
  const previousViewerStore = viewerSceneStores.get(viewer);
  // Commands resolve the store per viewer since plan-2776 (516dd3108).
  viewerSceneStores.set(viewer, fake);
  onTestFinished(() => {
    if (previousViewerStore) viewerSceneStores.set(viewer, previousViewerStore);
    else viewerSceneStores.delete(viewer);
  });
  return { root, viewer, doc };
}

describe('B2 — calls in flight read their predecessor inside the document queue', () => {
  it('250 and 500 dispatched together: prev null then 250; undo → 250 → absent', async () => {
    const { root, viewer, doc } = sceneRig();
    await registry.preload([SET_FIXED_TIME_STEP_HZ_COMMAND]);
    const [a, b] = await Promise.all([
      registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer }),
      registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 500 }, { origin: 'mcp', viewer }),
    ]);
    expect(a).toMatchObject({ ok: true, value: { hz: 250, previousHz: null, changed: true } });
    expect(b).toMatchObject({ ok: true, value: { hz: 500, previousHz: 250, changed: true } });
    expect(doc.ops.map((o) => [(o as SetSceneSettingOp).value, (o as SetSceneSettingOp).prev])).toEqual([[250, null], [500, 250]]);
    expect(storedSimStepHz(root)).toBe(500);

    await doc.undo();
    expect(storedSimStepHz(root)).toBe(250);
    await doc.undo();
    expect(storedSimStepHz(root)).toBeUndefined();
  });

  it('the same value twice in flight is one history step', async () => {
    const { viewer, doc } = sceneRig();
    await registry.preload([SET_FIXED_TIME_STEP_HZ_COMMAND]);
    const [a, b] = await Promise.all([
      registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer }),
      registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer }),
    ]);
    expect(a).toMatchObject({ ok: true, value: { changed: true } });
    expect(b).toMatchObject({ ok: true, value: { changed: false, previousHz: 250 } });
    expect(doc.opCount).toBe(1);
  });
});

let lastViewer: RVViewer | null = null;

describe('guard — SceneSettings root fields are never node field writes', () => {
  beforeEach(() => {
    const rig = sceneRig();
    lastViewer = rig.viewer;
  });

  it.each([['catalogUrls', ['https://example.invalid/catalog.json']], ['gridSizeMm', 250], ['physicsEnabled', false]] as const)(
    'component.setFields refuses %s with the owner-command or block reason and writes nothing',
    async (field, value) => {
      const commands = new CommandRegistry();
      ensureComponentCommandsRegistered(commands);
      const viewer = lastViewer!;
      const overlay = new RvExtrasEditorPlugin();
      (viewer as unknown as { getPlugin: (id: string) => unknown }).getPlugin = (id) => (id === 'rv-extras-editor' ? overlay : undefined);
      const root = viewer.currentModelRoot!;
      const before = structuredClone(root.userData.realvirtual.SceneSettings);
      const reason = field === 'physicsEnabled'
        ? `Field "${field}" is set with the command ${SET_PHYSICS_ENABLED_COMMAND}`
        : field === 'gridSizeMm'
          ? `Field "${field}" is set with the command planner.setGridSize`
          : `Field "${field}" is a scene root setting: the document save writes SceneSettings as one block, it cannot be set as a node field`;
      expect(fieldWriteRefusalOf('SceneSettings', field)).toBe(reason);

      const r = await commands.execute('component.setFields', {
        path: 'Plant', type: 'SceneSettings', props: JSON.stringify({ [field]: value }),
      }, { origin: 'mcp', viewer });
      expect(r).toMatchObject({ ok: true, value: { applied: {}, rejected: [{ field, reason }] } });
      expect(root.userData.realvirtual.SceneSettings).toEqual(before);
      expect(getSceneStore()!.document.opCount).toBe(0);

      // The inspector overlay (UI write path) refuses with the same text.
      expect(overlay.updateOverlayField('Plant', 'SceneSettings', field, value)).toBe(false);
      expect(overlay.lastRefusal).toBe(reason);
    },
  );

  it('the step keeps its own command as the owner', async () => {
    const commands = new CommandRegistry();
    ensureComponentCommandsRegistered(commands);
    const viewer = lastViewer!;
    (viewer as unknown as { getPlugin: (id: string) => unknown }).getPlugin = (id) => (id === 'rv-extras-editor' ? new RvExtrasEditorPlugin() : undefined);
    const r = await commands.execute('component.setFields', {
      path: 'Plant', type: 'SceneSettings', props: JSON.stringify({ fixedTimeStepHz: 250 }),
    }, { origin: 'mcp', viewer });
    expect(r).toMatchObject({
      ok: true,
      value: { applied: {}, rejected: [{ field: 'fixedTimeStepHz', reason: `Field "fixedTimeStepHz" is set with the command ${SET_FIXED_TIME_STEP_HZ_COMMAND}` }] },
    });
    expect(storedSimStepHz(viewer.currentModelRoot)).toBeUndefined();
  });
});
