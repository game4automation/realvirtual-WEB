// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, Vector3 } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { registerFieldTypeTrigger } from '../src/core/engine/rv-component-types';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { ensureDefaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered } from '../src/core/hmi/scene-settings-commands';
import { bodyPairKey } from '../src/core/engine/rv-collision-manager';
import { bodyNode, plainGroup } from './collision-fixture';
import { bootRealLoaderViewer } from './helpers/nested-placement-fixture';
import type { TestViewerHandle } from './helpers/create-test-viewer';

const FEATURE = 'collision-derive', TYPE = 'Plan2522DeriveActivation';
const UNAVAILABLE = 'collision-derive-unavailable', COMMERCIAL = 'collision-derive-commercial', LOADING = 'collision-derive-loading';
registerFieldTypeTrigger('SceneSettings', 'collisionPairs', TYPE, value => value === 'Automatic');

let handle: TestViewerHandle | undefined;
afterEach(() => { handle?.dispose(); handle = undefined; clearAllProblems(); vi.restoreAllMocks(); });
const problems = (code: string) => getProblems().filter(problem => problem.code === code);

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function plant(): Group {
  const root = new Group(); root.name = 'Plant';
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); mesh.name = 'Frame';
  root.add(mesh);
  return root;
}

/** Put settings on the GLB's scene, as the main document commands do. */
async function bytes(mode: 'Marked' | 'Automatic', root = plant()): Promise<ArrayBuffer> {
  const chunks = parseGlbChunks(await objectToGlb(root));
  const extras = ensureDefaultSceneExtras(chunks.json);
  ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { collisionPairs: mode };
  const result = rebuildGlbWithJson(chunks);
  return result.buffer.slice(result.byteOffset, result.byteOffset + result.byteLength) as ArrayBuffer;
}

function declare(features: FeatureLoader, activate: () => void | Promise<void>, optional = true, ready?: Promise<void>) {
  const load = vi.fn(async () => { if (ready) await ready; return { activate }; });
  features.define({ id: FEATURE, label: 'Automatic collision pairs', origin: 'commercial',
    activation: [`component:${TYPE}`], optional, failureCode: UNAVAILABLE, load });
  return load;
}

async function freshViewer() {
  const booted = await bootRealLoaderViewer(); handle = booted.h;
  return booted.h.viewer;
}

/** Real command/history and real viewer, with an in-memory transient scene document. */
async function coldFixture() {
  const viewer = await freshViewer(), data = await bytes('Marked');
  await viewer.loadModel('marked.glb', { data: data.slice(0) });
  await viewer.whenSceneReady();
  const previousStore = getSceneStore(), store = new SceneStore(viewer);
  const internals = store as unknown as {
    _workspace: unknown; _baseBytes: { key: string; bytes: ArrayBuffer };
    _adoptFromLoadedGlb(opts: { persistCamera: boolean }): void;
  };
  internals._workspace = { id: 'collision-activation', name: 'Cell', base: { kind: 'empty' }, transient: true };
  internals._baseBytes = { key: 'empty', bytes: data };
  internals._adoptFromLoadedGlb({ persistCamera: false });
  setSceneStore(store);
  onTestFinished(() => { store.dispose(); setSceneStore(previousStore!); });
  const registry = new CommandRegistry(); ensureSceneSettingsCommandsRegistered(registry);
  const gate = deferred(), activate = vi.fn(), load = declare(viewer.features, activate, true, gate.promise);
  // Count only this feature: the loader also ensures unrelated `scene:ready`
  // features (library-component-diagnose) after the load, and that call may
  // land after this spy is installed.
  const ensure = vi.fn(), original = viewer.features.ensure.bind(viewer.features);
  vi.spyOn(viewer.features, 'ensure').mockImplementation((...args: Parameters<typeof original>) => {
    if (args[0] === FEATURE) ensure(...args);
    return original(...args);
  });
  const setAutomatic = () => registry.execute('scene.setCollisionPairs', { value: 'Automatic' }, { origin: 'mcp', viewer });
  return { viewer, store, gate, activate, load, ensure, setAutomatic };
}

describe('optional activation before bake (plan-2522, plugins 9)', () => {
  it.each([true, false])('main model: optional=%s, rejected activation preserves only the optional load', async optional => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const features = new FeatureLoader({} as RVViewer);
    declare(features, () => { throw new Error('derive unavailable'); }, optional);
    const scene = new Scene(), bakeRegistry = new BakeRegistry();
    try {
      const loading = loadGLB('automatic.glb', scene, { data: await bytes('Automatic'), features,
        loadKinematicsSidecar: false, bakeRegistry, bakePickPort: createPickBuildPort({ createWorker: () => null }) });
      if (optional) {
        const result = await loading;
        expect(result.bakedAsset).toBeDefined(); expect(scene.children).toContain(result.root);
        expect(getSceneSettings(result.root)?.collisionPairs).toBe('Automatic');
      } else {
        await expect(loading).rejects.toThrow('derive unavailable'); expect(scene.children).toHaveLength(0);
      }
      expect(problems(UNAVAILABLE)).toHaveLength(1);
      expect(problems(UNAVAILABLE)[0].detail).toContain(FEATURE);
      expect(problems(UNAVAILABLE)[0].detail).toContain('derive unavailable');
      expect(problems(COMMERCIAL)).toHaveLength(0);
    } finally { bakeRegistry.releaseAll(); }
  });

  it.each([true, false])('placement: optional=%s, rejected import preserves only the optional bake', async optional => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const features = new FeatureLoader({} as RVViewer);
    features.define({ id: FEATURE, label: 'Automatic collision pairs', origin: 'commercial', optional,
      failureCode: UNAVAILABLE, activation: [`component:${TYPE}`], load: async () => { throw new Error('chunk offline'); } });
    const root = plant(); root.userData.realvirtual = { SceneSettings: { collisionPairs: 'Automatic' } };
    const bakeRegistry = new BakeRegistry();
    const instancer = new PlacementInstancer({ bakeRegistry: () => bakeRegistry,
      loader: { loadAsync: async () => ({ scene: root }) } as unknown as GLTFLoader,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
      ensureComponentTypes: types => features.ensureForComponentTypes(types),
    });
    try {
      const loading = instancer.resolveBaked({ catalogId: 'cat:automatic', glbUrl: 'blob:automatic' });
      if (optional) expect((await loading).chunks.length).toBeGreaterThan(0);
      else await expect(loading).rejects.toThrow('chunk offline');
      expect(problems(UNAVAILABLE)).toHaveLength(1);
      expect(problems(COMMERCIAL)).toHaveLength(0);
    } finally { bakeRegistry.releaseAll(); instancer.dispose(); }
  });

  it('a different required feature still rejects after an optional feature failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const features = new FeatureLoader({} as RVViewer);
    declare(features, () => { throw new Error('optional'); });
    features.define({ id: 'required', label: 'Required', origin: 'core', activation: [`component:${TYPE}`],
      load: async () => { throw new Error('required'); } });
    await expect(features.ensureForComponentTypes([TYPE])).rejects.toThrow('required');
    expect(getProblems().find(p => p.id === 'feature-load-failed:required')).toBeDefined();
  });
});

describe('Community Automatic (plan-2522 F0)', () => {
  it('Automatic without roles activates only public collision before bake and reports once per load', async () => {
    const viewer = await freshViewer();
    expect(viewer.features.isDeclared(FEATURE)).toBe(false);
    expect(viewer.features.isActive('collision')).toBe(false);
    const ensure = vi.spyOn(viewer.features, 'ensureForComponentTypes');
    await viewer.loadModel('automatic.glb', { data: await bytes('Automatic') });
    await viewer.whenSceneReady();
    expect(ensure.mock.calls.some(([types]) => [...types].includes('CollisionRole'))).toBe(true);
    expect(viewer.features.isActive('collision')).toBe(true);
    expect(viewer.collisionManager).not.toBeNull();
    expect(problems(COMMERCIAL)).toHaveLength(1);
    viewer.resetSimulation(); viewer.resetSimulation();
    expect(problems(COMMERCIAL)).toHaveLength(1);
    expect(viewer.collisionManager!.candidateProvider).toBeNull();
    await viewer.loadModel('marked.glb', { data: await bytes('Marked') });
    expect(problems(COMMERCIAL)).toHaveLength(0);
    await viewer.loadModel('automatic-again.glb', { data: await bytes('Automatic') });
    expect(problems(COMMERCIAL)).toHaveLength(1);
  }, 60_000);

  it.each(['community', 'optional-failure'] as const)('%s: Automatic keeps the frozen ordered role pairs', async build => {
    const viewer = await freshViewer();
    if (build === 'optional-failure') {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      declare(viewer.features, () => { throw new Error('derive unavailable'); });
    }
    const root = plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true, pos: [1, 0, 0], size: [1.2, 1, 0.8] }),
      bodyNode('Block', { role: 'Environment', mover: true, at: [1.8, 0.17, 0.13] }),
      bodyNode('Tool', { role: 'Tool', at: [20, 0, 0] }),
      bodyNode('OtherBlock', { role: 'Environment', at: [30, 0, 0] }),
    );
    await viewer.loadModel('automatic-roles.glb', { data: await bytes('Automatic', root) });
    await viewer.whenSceneReady();
    const manager = viewer.collisionManager!;
    const robot = viewer.currentModelRoot!.getObjectByName('Robot')!;
    robot.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI);
    manager.update(1 / 60);
    const actual = manager.pairs.map(pair => {
      const a = manager.bodies[pair.i], b = manager.bodies[pair.j];
      return { key: bodyPairKey(`Asset/${a.root.name}`, `Asset/${b.root.name}`), roles: [a.role, b.role],
        state: manager.pairStateOf(a.key, b.key) };
    });
    const reference = await commands.collisionLegacyGolden(); // read only, even in a golden-update run
    expect(reference.json).not.toBeNull();
    expect(actual).toEqual(JSON.parse(reference.json!).scenarios.plainRoles.stages[0].candidates);
    expect(problems(COMMERCIAL)).toHaveLength(build === 'community' ? 1 : 0);
    expect(problems(UNAVAILABLE)).toHaveLength(build === 'optional-failure' ? 1 : 0);
    expect(manager.candidateProvider).toBeNull();
  }, 60_000);

  it('a placement carrying Automatic does not issue a main-document notice', async () => {
    const viewer = await freshViewer();
    await viewer.loadModel('marked.glb', { data: await bytes('Marked') });
    const root = plant(); root.userData.realvirtual = { SceneSettings: { collisionPairs: 'Automatic' } };
    const bakeRegistry = new BakeRegistry();
    const instancer = new PlacementInstancer({ bakeRegistry: () => bakeRegistry,
      loader: { loadAsync: async () => ({ scene: root }) } as unknown as GLTFLoader,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
      ensureComponentTypes: types => viewer.features.ensureForComponentTypes(types),
    });
    try {
      await instancer.resolveBaked({ catalogId: 'cat:placement-auto', glbUrl: 'blob:placement-auto' });
      viewer.resetSimulation();
      expect(problems(COMMERCIAL)).toHaveLength(0);
      expect(getSceneSettings(viewer.currentModelRoot!)?.collisionPairs).toBe('Marked');
    } finally { bakeRegistry.releaseAll(); instancer.dispose(); }
  }, 60_000);
});

describe('cold Marked to Automatic (plan-2522 R3 #2)', () => {
  it.each(['commit', 'rollback'] as const)('prepares only after a transaction %s has committed', async action => {
    const f = await coldFixture(), document = f.store.document;
    const token = document.beginTransaction('Collision preferences');
    expect(await f.setAutomatic()).toMatchObject({ ok: true });
    expect(f.load).not.toHaveBeenCalled();
    if (action === 'commit') {
      await document.endTransaction(token);
      await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1));
      f.gate.resolve(); await f.viewer.features.ensure(FEATURE, 'intent');
    } else {
      await document.abortTransaction(token);
      expect(f.load).not.toHaveBeenCalled(); expect(document.opCount).toBe(0);
      expect(getSceneSettings(f.viewer.currentModelRoot!)?.collisionPairs).toBe('Marked');
    }
  }, 60_000);

  it('commits then requests once; the first reset keeps F0, completion waits for a later reset', async () => {
    const f = await coldFixture();
    expect(f.viewer.features.isActive(FEATURE)).toBe(false); expect(f.load).not.toHaveBeenCalled();
    expect(await f.setAutomatic()).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.store.document.opCount).toBe(1); expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(await f.setAutomatic()).toMatchObject({ ok: true, value: { changed: false } });
    f.viewer.resetSimulation(); f.viewer.resetSimulation();
    expect(f.load).toHaveBeenCalledTimes(1); expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(problems(LOADING)).toHaveLength(1);
    expect(f.viewer.collisionManager?.candidateProvider ?? null).toBeNull();
    f.gate.resolve();
    await vi.waitFor(() => expect(f.viewer.features.isActive(FEATURE)).toBe(true));
    expect(problems(LOADING)).toHaveLength(0);
    const ensureCalls = f.ensure.mock.calls.length;
    f.viewer.resetSimulation();
    expect(f.ensure).toHaveBeenCalledTimes(ensureCalls);
    expect(f.viewer.collisionManager?.candidateProvider ?? null).toBeNull();
    // Installing the real provider on the next reset belongs to phase 1d-ii.
  }, 60_000);

  it('reset also prepares a value restored by redo, without an activation side effect in history', async () => {
    const f = await coldFixture();
    await f.setAutomatic(); f.gate.resolve();
    await vi.waitFor(() => expect(f.viewer.features.isActive(FEATURE)).toBe(true));
    await f.store.document.undo();
    // A fresh loader models code that has never been loaded for the restored value.
    const features = new FeatureLoader(f.viewer), gate = deferred();
    const load = declare(features, () => gate.promise);
    Object.assign(f.viewer, { features });
    await f.store.document.redo();
    expect(load).not.toHaveBeenCalled();
    f.viewer.resetSimulation();
    expect(problems(LOADING)).toHaveLength(1);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    gate.resolve(); await features.ensure(FEATURE, 'intent');
  }, 60_000);

  it.each([
    ['undo', 'resolve'], ['undo', 'reject'],
    ['undo-redo', 'resolve'], ['undo-redo', 'reject'],
    ['model-change', 'resolve'], ['model-change', 'reject'],
  ] as const)('%s during activation drops an obsolete %s completion', async (action, outcome) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await coldFixture();
    await f.setAutomatic(); f.viewer.resetSimulation();
    await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1));
    if (action === 'model-change') {
      const generation = f.viewer.loadGeneration;
      await f.viewer.loadModel('replacement.glb', { data: await bytes('Marked') });
      expect(f.viewer.loadGeneration).toBeGreaterThan(generation);
    } else {
      await f.store.document.undo();
      if (action === 'undo-redo') await f.store.document.redo();
      expect(f.ensure).toHaveBeenCalledTimes(1);
    }
    if (outcome === 'reject') f.gate.reject(new Error('obsolete activation'));
    else f.gate.resolve();
    await vi.waitFor(() => expect(f.viewer.features.hasActivationsInFlight()).toBe(false));
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.viewer.features.isActive(FEATURE)).toBe(false);
    expect(problems(UNAVAILABLE)).toHaveLength(0);
    expect(problems(LOADING)).toHaveLength(0);
    expect(f.viewer.collisionManager?.candidateProvider ?? null).toBeNull();
  }, 60_000);

  it('a current activation failure reports its cause and keeps F0', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await coldFixture();
    await f.setAutomatic(); f.viewer.resetSimulation();
    f.gate.reject(new Error('derive offline'));
    await vi.waitFor(() => expect(problems(UNAVAILABLE)).toHaveLength(1));
    expect(problems(UNAVAILABLE)[0].detail).toContain('derive offline');
    expect(problems(LOADING)).toHaveLength(0);
    expect(f.viewer.collisionManager?.candidateProvider ?? null).toBeNull();
  }, 60_000);
});
