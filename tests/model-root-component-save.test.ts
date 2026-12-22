// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2523 §9.11: command edits at the actual GLB document root survive the
 * document bake and reload, including undo (node-identity 12, commands-mcp 3).
 * A child promoted to currentModelRoot would miss the root write/bake boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Vector3 } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { disposeModelSubtree } from '../src/core/engine/rv-dispose-subtree';
import { ROOT_OCCURRENCE } from '../src/core/engine/rv-node-id';
import { parseWebStartLayout, type WebStartLayoutConfig } from '../src/core/engine/rv-web-start-layout';
import { defaultSceneExtras, parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getActiveAssetContext, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureCameraCommandsRegistered } from '../src/core/hmi/camera-commands';
import { ensureWebStartLayoutCommandsRegistered } from '../src/core/hmi/web-start-layout-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { clearBySource } from '../src/core/hmi/instruction-store';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import '../src/core/engine/rv-showcase';

const panelKind = 'model-root-save-test';
let previousStore: ReturnType<typeof getSceneStore>;
let previousAsset: ReturnType<typeof getActiveAssetContext>;
let previousTarget: ReturnType<typeof getActiveEditTarget>;
let store: SceneStore | undefined;
let overlay: RvExtrasEditorPlugin | undefined;
let unregisterPanel: (() => void) | undefined;
const loadedModels: LoadResult[] = [];
const bakeRegistry = new BakeRegistry();

beforeEach(() => {
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext();
  previousTarget = getActiveEditTarget();
  setActiveAssetContext(null);
  setActiveEditTarget(null);
  unregisterPanel = registerPanelOpener(panelKind, { title: 'Root save test', setOpen() {} });
  ensureComponentCommandsRegistered();
  ensureCameraCommandsRegistered();
  ensureWebStartLayoutCommandsRegistered();
});

afterEach(() => {
  overlay?.dispose(); overlay = undefined;
  store?.dispose(); store = undefined;
  for (const loaded of loadedModels.splice(0)) {
    if (loaded.bakeInstance) bakeRegistry.release(loaded.bakeInstance);
    if (loaded.bakedAsset) {
      loaded.bakedAsset.retired = true;
      if (loaded.bakedAsset.instances === 0) loaded.bakedAsset.dispose();
    }
    disposeModelSubtree(loaded.root);
  }
  unregisterPanel?.(); unregisterPanel = undefined;
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
  setActiveEditTarget(previousTarget);
  clearBySource('start-layout');
  vi.restoreAllMocks();
});

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  return bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    : bytes.slice(0);
}

function storedLayout(bytes: ArrayBuffer | Uint8Array): unknown {
  const rv = defaultSceneExtras(parseGlbChunks(bytes).json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.WebStartLayout;
}

async function load(bytes: ArrayBuffer | Uint8Array): Promise<LoadResult> {
  const loaded = await loadBakedGLB('model-root-component-save.glb', new Scene(), {
    data: toArrayBuffer(bytes), bakeRegistry, loadKinematicsSidecar: false,
  });
  loadedModels.push(loaded);
  return loaded;
}

async function fixture(withShowcase = false) {
  // Export a Scene, so the component is in scenes[scene].extras, not nodes[i].extras.
  // Author a complete block: camera-only capture must preserve even the less visible fields.
  const authored: WebStartLayoutConfig = {
    ...parseWebStartLayout({}).config,
    Mode: 'commissioning', SimState: 'pause', SpeedFactor: 0.5,
    UseCamera: false, CameraPosition: { x: 100, y: 200, z: 300 },
    CameraTarget: { x: 10, y: 20, z: 30 }, CameraProjection: 'orthographic',
    CameraFov: 35, CameraOrthoHeight: 2400,
    Panels: [{ Kind: panelKind, Target: null, Open: true, X: 20, Y: 40, W: 400, H: 300, Collapsed: true }],
    Overlays: [{ Category: 'signals', Visible: false }],
    Groups: [{ Group: 'Authored group', Visible: false }], GroupIsolation: 'Authored group',
    AutoFilters: [{ ComponentType: 'realvirtual.Drive', Hidden: true }], RenderMode: 'keep',
  };
  const source = new Scene();
  source.name = 'RootComponentDocument';
  source.userData.realvirtual = { WebStartLayout: structuredClone(authored),
    ...(withShowcase ? { Showcase: { Category: 'robotics', Order: 100, Featured: false, TryThis: ['Before'] } } : {}) };
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshStandardMaterial({ color: 0x445566 });
  const body = new Mesh(geometry, material);
  body.name = 'Body';
  source.add(body);
  let bytes: ArrayBuffer;
  try { bytes = await objectToGlb(source); }
  finally { geometry.dispose(); material.dispose(); }
  expect(storedLayout(bytes)).toEqual(authored);

  const loaded = await load(bytes);
  const root = loaded.root;
  expect(loaded.registry.rootOfOccurrence(ROOT_OCCURRENCE)).toBe(root);
  expect(root.userData.realvirtual?.WebStartLayout).toEqual(authored);
  root.traverse(node => {
    if (node !== root) expect(node.userData.realvirtual?.WebStartLayout).toBeUndefined();
  });
  const path = loaded.registry.getPathForNode(root);
  expect(path, 'The real loaded document root must have a registry path').toBeTruthy();

  const camera = new PerspectiveCamera(55, 1, 0.1, 100);
  camera.position.set(1.2, 2.4, 3.6);
  overlay = new RvExtrasEditorPlugin();
  const viewer = {
    currentModelRoot: root, registry: loaded.registry, lastLoadResult: loaded,
    currentModelScope: null, currentModelUrl: 'model-root-component-save.glb', documentOpenId: 1,
    modes: { activeMode: 'hmi' }, features: { ensure: async () => {} },
    camera, controls: { target: new Vector3(0.1, 0.2, 0.3) }, projection: 'perspective', fov: 55,
    signalStore: null, transportManager: null, drives: [], simTime: 0,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? overlay : undefined,
    on: () => () => {}, emit() {}, markRenderDirty() {},
  } as unknown as RVViewer;
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  expect(viewer.currentModelRoot).toBe(loaded.root);
  store = new SceneStore(viewer);
  const documentStore = store;
  const internals = documentStore as unknown as {
    _ensureBaseBytes(): Promise<ArrayBuffer | null>;
    _adoptFromLoadedGlb(opts: { persistCamera: boolean }): void;
    _bakeCurrent(): Promise<Uint8Array | null>;
  };
  // Same save seam as sim-step-hz-document-flows: only source-byte IO is replaced.
  // The command target, unified history, materialisation, resolver and bake are real.
  vi.spyOn(internals, '_ensureBaseBytes').mockImplementation(async () => bytes);
  internals._adoptFromLoadedGlb({ persistCamera: false });
  setSceneStore(documentStore);

  const saveReload = async (expected: WebStartLayoutConfig): Promise<void> => {
    await documentStore.document.whenIdle();
    const saved = await internals._bakeCurrent();
    expect(saved, 'The document save must produce GLB bytes').not.toBeNull();
    expect(storedLayout(saved!)).toEqual(expected);
    const reloaded = await load(saved!);
    expect(reloaded.registry.rootOfOccurrence(ROOT_OCCURRENCE)).toBe(reloaded.root);
    expect(reloaded.root.userData.realvirtual?.WebStartLayout).toEqual(expected);
    // Reload independently: the original open document retains its one undo history.
    expect(viewer.currentModelRoot).toBe(root);
  };
  return { viewer, root, path: path!, doc: documentStore.document, before: structuredClone(authored), saveReload,
    saveBytes: () => internals._bakeCurrent(), sourceBytes: bytes };
}

async function execute(viewer: RVViewer, id: string, args: unknown) {
  const result = await commandRegistry.execute(id, args, { viewer, origin: 'ui' });
  expect(result.ok, `${id}: ${JSON.stringify(result)}`).toBe(true);
  if (!result.ok) throw new Error(`${id}: ${result.reason}`);
  // Some commands return a refusal inside a successful registry envelope.
  const value = result.value as { ok?: boolean; error?: string; rejected?: unknown[]; applied?: unknown };
  expect(value?.ok, `${id}: ${JSON.stringify(value)}`).not.toBe(false);
  expect(value?.error, `${id}: ${JSON.stringify(value)}`).toBeUndefined();
  expect(value?.rejected ?? [], `${id}: ${JSON.stringify(value)}`).toEqual([]);
  return value;
}

describe('plan-2523 §9.11 — WebStartLayout at the real document root', () => {
  it('component.setFields survives save/reload, then undo saves the previous value without changing other fields', async () => {
    const { viewer, root, path, doc, before, saveReload } = await fixture();
    const fields = { SpeedFactor: 2 };
    const result = await execute(viewer, 'component.setFields', {
      path, type: 'WebStartLayout', props: JSON.stringify(fields),
    });
    expect(result.applied).toEqual(fields);
    expect(doc.opCount).toBe(1);
    const expected = { ...before, ...fields };
    expect(root.userData.realvirtual.WebStartLayout).toEqual(expected);
    await saveReload(expected);

    expect(doc.canUndo(), 'The root field edit must be one undoable document step').toBe(true);
    await doc.undo();
    expect(doc.opCount).toBe(0);
    expect(root.userData.realvirtual.WebStartLayout).toEqual(before);
    await saveReload(before);
  });

  it('layout.capture(camera) changes only camera fields and saves/reloads both capture and undo', async () => {
    const { viewer, root, doc, before, saveReload } = await fixture();
    await execute(viewer, 'layout.capture', { parts: ['camera'] });
    const cameraFields = {
      UseCamera: true, CameraPosition: { x: -1200, y: 2400, z: 3600 },
      CameraTarget: { x: -100, y: 200, z: 300 }, CameraProjection: 'perspective' as const,
      CameraFov: 55, CameraOrthoHeight: 0,
    };
    for (const field of Object.keys(cameraFields)) {
      expect(cameraFields[field as keyof typeof cameraFields]).not.toEqual(before[field as keyof WebStartLayoutConfig]);
    }
    const expected = { ...before, ...cameraFields };
    expect(root.userData.realvirtual.WebStartLayout).toEqual(expected);
    expect(doc.opCount, 'All captured camera fields must form one history step').toBe(1);
    await saveReload(expected);

    expect(doc.canUndo(), 'One undo must restore all original camera fields').toBe(true);
    await doc.undo();
    expect(doc.opCount).toBe(0);
    expect(root.userData.realvirtual.WebStartLayout).toEqual(before);
    await saveReload(before);
  });
});

it('bakes Showcase root fields without touching DocumentInfo', async () => {
  const { materialise } = await import('../src/core/hmi/scene/rv-scene-edits');
  const { bakeIntoGlb } = await import('../src/core/hmi/scene/rv-scene-glb-bake');
  const { rebuildGlbWithJson, parseGlbChunks, defaultSceneExtras } = await import('../src/core/persistence/rv-glb-chunks');
  const info = { summary: 'Keep this', description: 'Unchanged' };
  const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [], extras: { realvirtual: { DocumentInfo: info } } }] };
  const bytes = rebuildGlbWithJson({ json, bytes: new Uint8Array(), restOffset: 0 });
  const op = { id: 'showcase-save', ts: 1, schemaV: 1 as const, kind: 'setRootComponentField' as const,
    component: 'Showcase' as const, field: 'Category', value: 'robotics', prev: undefined };
  const saved = await bakeIntoGlb(bytes, materialise([op]), { locate: () => null });
  const rv = defaultSceneExtras(parseGlbChunks(saved.glb).json)?.realvirtual as Record<string, unknown> | undefined;
  expect(rv?.Showcase).toEqual({ Category: 'robotics' });
  expect(rv?.DocumentInfo).toEqual(info);
  const editedInfo = { ...info, v: 1 as const, summary: 'Changed independently' };
  const savedInfo = await bakeIntoGlb(saved.glb, materialise([]), { locate: () => null }, { documentInfo: editedInfo });
  const reloaded = defaultSceneExtras(parseGlbChunks(savedInfo.glb).json)?.realvirtual as Record<string, unknown> | undefined;
  expect(reloaded?.DocumentInfo).toEqual(editedInfo);
  expect(reloaded?.Showcase).toEqual(rv?.Showcase);
});

it('edits visible Try this through commands with real document undo and redo', async () => {
  const { viewer, root, path, doc } = await fixture(true);
  const { TryThisPlugin } = await import('../src/features/try-this.body');
  const plugin = new TryThisPlugin();
  plugin.init(viewer, {
    documentOpenId: 1, documentRoot: () => root,
    modelProvenance: { source: 'share', trusted: false, digest: 'undo-showcase' },
    whenDocumentOpened: async () => ({ openId: 1 }), registerUISlots: () => () => {},
  } as never);
  try {
    plugin.onModelLoaded();
    await vi.waitFor(() => expect(plugin.store.getSnapshot().texts).toEqual(['Before']));
    await execute(viewer, 'component.setFields', {
      path, type: 'Showcase', props: JSON.stringify({ TryThis: ['Press Play'] }),
    });
    expect(root.userData.realvirtual.Showcase.TryThis).toEqual(['Press Play']);
    expect(plugin.store.getSnapshot().texts).toEqual(['Press Play']);
    expect(doc.canUndo()).toBe(true);
    await doc.undo();
    expect(root.userData.realvirtual.Showcase.TryThis).toEqual(['Before']);
    expect(plugin.store.getSnapshot().texts).toEqual(['Before']);
    await doc.redo();
    expect(root.userData.realvirtual.Showcase.TryThis).toEqual(['Press Play']);
    expect(plugin.store.getSnapshot().texts).toEqual(['Press Play']);
  } finally { plugin.dispose(); }
});

it.each(['hmi', 'planner'])('adds Showcase through the shared command in %s with undo/redo', async mode => {
  const { viewer, root, path, doc, saveBytes, sourceBytes } = await fixture();
  Object.assign(viewer.modes, { activeMode: mode });
  const args = { path, type: 'Showcase' };
  const result = await commandRegistry.execute('component.addRoot', args, { viewer, origin: 'mcp' });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(root.userData.realvirtual.Showcase).toEqual({ Category: '', Order: 100, Featured: false, TryThis: [], HideDemoNotice: false });
  expect(doc.opCount).toBe(1);
  const saved = structuredClone(root.userData.realvirtual.Showcase);
  const addedBytes = (await saveBytes())!;
  const original = parseGlbChunks(sourceBytes), added = parseGlbChunks(addedBytes);
  expect(added.bytes.slice(added.restOffset)).toEqual(original.bytes.slice(original.restOffset));
  expect((defaultSceneExtras(added.json)?.realvirtual as Record<string, unknown>).Showcase).toEqual(saved);
  await doc.undo();
  expect(root.userData.realvirtual).not.toHaveProperty('Showcase');
  const undone = parseGlbChunks((await saveBytes())!);
  expect((defaultSceneExtras(undone.json)?.realvirtual as Record<string, unknown>)).not.toHaveProperty('Showcase');
  await doc.redo();
  expect(root.userData.realvirtual.Showcase).toEqual(saved);
  expect((await commandRegistry.execute('component.addRoot', args, { viewer, origin: 'ui' })).ok).toBe(false);
});

it('preserves the compressed BIN tail and every other JSON field when adding root metadata', async () => {
  const { materialise } = await import('../src/core/hmi/scene/rv-scene-edits');
  const { bakeIntoGlb } = await import('../src/core/hmi/scene/rv-scene-glb-bake');
  const { rebuildGlbWithJson } = await import('../src/core/persistence/rv-glb-chunks');
  const json = { asset: { version: '2.0' }, scene: 0,
    extensionsUsed: ['KHR_draco_mesh_compression'],
    meshes: [{ primitives: [{ extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } } }] }],
    scenes: [{ nodes: [], extras: { realvirtual: { NodeId: '79f397ee-d84f-4e31-b35a-cf774cbb5f32', idVersion: 1, DocumentInfo: { summary: 'Keep' } } } }] };
  const tail = new Uint8Array([8, 0, 0, 0, 66, 73, 78, 0, 21, 33, 54, 87, 12, 45, 98, 76]);
  const bytes = rebuildGlbWithJson({ json, bytes: tail, restOffset: 0 });
  const op = { id: 'add-showcase', ts: 1, schemaV: 1 as const, kind: 'setRootComponentField' as const,
    component: 'Showcase' as const, field: 'Category', value: '', prev: undefined, componentWasAbsent: true };
  const saved = await bakeIntoGlb(bytes, materialise([op]), { locate: () => null });
  const parsed = parseGlbChunks(saved.glb);
  expect(new Uint8Array(saved.glb).slice(parsed.restOffset)).toEqual(tail);
  const rv = defaultSceneExtras(parsed.json)?.realvirtual as Record<string, unknown>;
  expect(rv.Showcase).toEqual({ Category: '' });
  delete rv.Showcase;
  expect(parsed.json).toEqual(json);
});
