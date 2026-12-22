// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { onTestFinished, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { loadGLB, type LoadResult } from '../../src/core/engine/rv-scene-loader';
import { defaultSceneExtras, ensureDefaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext } from '../../src/core/editor/active-asset-store';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_PHYSICS_ENABLED_COMMAND } from '../../src/core/hmi/scene-settings-commands';
import { SimulationLoop } from '../../src/core/engine/rv-simulation-loop';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { getSceneSettings } from '../../src/core/engine/rv-asset-reference';

export function arrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  return bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer : bytes.slice(0);
}
export async function reloadPhysics(bytes: ArrayBuffer | Uint8Array): Promise<LoadResult> {
  return loadGLB('plant.glb', new Scene(), { data: arrayBuffer(bytes), preserveHierarchy: true, loadKinematicsSidecar: false });
}
export function physicsBlock(bytes: Uint8Array): Record<string, unknown> | undefined {
  const rv = defaultSceneExtras(parseGlbChunks(bytes).json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

/** Real scene document, GLB bake/load and editor-to-scene handback, without a renderer. */
export async function scenePhysicsFixture(initial: boolean | null = null, components: Record<string, unknown> = {}) {
  const previousStore = getSceneStore(), previousAsset = getActiveAssetContext();
  setActiveAssetContext(null);
  const plant = new Group(); plant.name = 'Plant';
  const floor = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); floor.name = 'Floor';
  plant.add(floor);
  const chunks = parseGlbChunks(new Uint8Array(await objectToGlb(plant)));
  if (Object.keys(components).length) {
    ensureDefaultSceneExtras(chunks.json).realvirtual = structuredClone(components);
  }
  if (initial !== null) {
    const extras = ensureDefaultSceneExtras(chunks.json);
    ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { physicsEnabled: initial };
  }
  const bytes = rebuildGlbWithJson(chunks);
  const viewer = {
    currentModelRoot: null as Group | null, registry: null as NodeRegistry | null,
    lastLoadResult: null as LoadResult | null, currentModelScope: null, currentModelUrl: null,
    modes: { activeMode: 'hmi' }, loop: new SimulationLoop(), simTime: 3,
    getPlugin: () => undefined, on: () => () => {}, emit: vi.fn(),
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    signalStore: null, drives: [], transportManager: null, loadScene: vi.fn(),
  };
  const show = async (data: ArrayBuffer | Uint8Array) => {
    const loaded = await reloadPhysics(data);
    viewer.currentModelRoot = loaded.root as Group;
    viewer.registry = loaded.registry; viewer.lastLoadResult = loaded;
  };
  const store = new SceneStore(viewer as unknown as RVViewer);
  const internals = store as unknown as {
    _workspace: unknown; _baseBytes: { key: string; bytes: ArrayBuffer };
    _adoptFromLoadedGlb(opts: { persistCamera: boolean }): void;
    _ensureBaseBytes(): Promise<ArrayBuffer | null>;
    _installBodyUrl(bytes: Uint8Array): string;
    _bakeCurrent(): Promise<Uint8Array | null>;
  };
  internals._workspace = { id: 'physics-cell', name: 'Cell', base: { kind: 'empty' }, transient: true };
  internals._baseBytes = { key: 'empty', bytes: arrayBuffer(bytes) };
  const baseSpy = vi.spyOn(internals, '_ensureBaseBytes').mockImplementation(async () => internals._baseBytes.bytes);
  let installed: Uint8Array | null = null;
  const installSpy = vi.spyOn(internals, '_installBodyUrl').mockImplementation(data => { installed = data; return 'blob:projection'; });
  viewer.loadScene.mockImplementation(async () => { await show(installed!); });
  onTestFinished(() => {
    store.dispose(); baseSpy.mockRestore(); installSpy.mockRestore();
    setSceneStore(previousStore!); setActiveAssetContext(previousAsset);
  });
  await show(bytes);
  internals._adoptFromLoadedGlb({ persistCamera: false });
  setSceneStore(store);
  const registry = new CommandRegistry(); ensureSceneSettingsCommandsRegistered(registry);
  const typedViewer = viewer as unknown as RVViewer;
  return {
    viewer: typedViewer, store, registry, bytes,
    value: () => getSceneSettings(viewer.currentModelRoot!)?.physicsEnabled,
    execute: (value: boolean | null) => registry.execute(SET_PHYSICS_ENABLED_COMMAND, { value }, { origin: 'ui', viewer: typedViewer }),
    bake: async () => (await internals._bakeCurrent())!,
    async handback(exported: Uint8Array) {
      store.adoptProjectedBaseBytes(arrayBuffer(exported));
      await store.reprojectFromBaseBytes();
    },
  };
}
