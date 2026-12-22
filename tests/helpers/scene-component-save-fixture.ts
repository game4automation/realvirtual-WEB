// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { Group, Object3D, Scene } from 'three';
import { expect } from 'vitest';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { loadGLB } from '../../src/core/engine/rv-scene-loader';
import { getNodeId, setNodeId, RV_NODE_ID_KEY } from '../../src/core/engine/rv-node-id';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { parseGlbChunks } from '../../src/core/persistence/rv-glb-chunks';
import { freshOpId } from '../../src/core/hmi/scene/rv-scene-edits';
import { bootRealLoaderViewer, dataUrlOf, type Booted } from './nested-placement-fixture';
import { installFakeDocumentProject } from './fake-document-project';
import { clearAllScenes, setDraftScope } from '../../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../../src/core/hmi/rv-edit-target';
import { resetProjectStore } from '../../src/core/project/project-store';
import { clearAllDocumentAliases } from '../../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../../src/core/ops/rv-document-drafts';
import { clearAllBlobs } from '../../src/core/storage/rv-opfs-blobs';

export async function resetComponentSaveStorage(): Promise<void> {
  localStorage.clear(); clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null);
  setOpenDocumentBase(null); setActiveEditTarget(null);
  clearSceneMutationListeners(); clearSceneSyncNotices(); resetProjectStore();
  await __clearDraftStoresForTests(); await clearAllBlobs();
}

export const SOURCE_ID = 'doc_component_source';
export const SOURCE_PATH = 'models/Source.glb';
export const POINT_ID = 'component-point';
export const GROUP_ID = 'component-group';
export const header = () => ({ id: freshOpId(), ts: Date.now(), schemaV: 1 as const });
export const arrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

/** Synthetic own nodes, no customer geometry and no preset save result. */
export async function componentSource(binding?: Record<string, unknown>): Promise<Uint8Array> {
  const root = new Group(); root.name = 'Cell'; setNodeId(root, 'component-cell');
  const point = new Object3D(); point.name = 'Point'; setNodeId(point, POINT_ID);
  point.userData.realvirtual.IKTarget = {};
  if (binding !== undefined) point.userData.realvirtual.MotionTarget = structuredClone(binding);
  const group = new Object3D(); group.name = 'Motion'; setNodeId(group, GROUP_ID);
  group.userData.realvirtual.MotionGroup = { Kind: 'Robot' };
  root.add(point, group);
  return new Uint8Array(await objectToGlb(root));
}

export function pointIn(root: Object3D): Object3D {
  let point: Object3D | undefined;
  root.traverse(n => { if (getNodeId(n) === POINT_ID) point = n; });
  expect(point, 'the target NodeId survives the real load').toBeDefined();
  return point!;
}

/** Read the stored file independently of live state and materialise(). */
export function bindingInFile(bytes: Uint8Array): Record<string, unknown> | undefined {
  const nodes = parseGlbChunks(arrayBuffer(bytes)).json.nodes as
    Array<{ extras?: { realvirtual?: Record<string, unknown> } }>;
  const target = nodes.find(n => n.extras?.realvirtual?.[RV_NODE_ID_KEY] === POINT_ID);
  expect(target, 'the saved file contains the target NodeId').toBeDefined();
  return target!.extras?.realvirtual?.MotionTarget as Record<string, unknown> | undefined;
}

export async function loadedBinding(bytes: Uint8Array): Promise<Record<string, unknown> | undefined> {
  const result = await loadGLB('component-check.glb', new Scene(), {
    data: arrayBuffer(bytes), preserveHierarchy: true, loadKinematicsSidecar: false,
  });
  return pointIn(result.root).userData.realvirtual?.MotionTarget;
}

/** Only I/O is substituted: real viewer, document/executor, fold, bake and reopen. */
export async function componentSaveWorld(kind: 'first-save' | 'save-as', binding?: Record<string, unknown>) {
  const source = await componentSource(binding);
  const project = installFakeDocumentProject({
    documents: kind === 'save-as' ? [{ id: SOURCE_ID, path: SOURCE_PATH, name: 'Source' }] : [],
    files: kind === 'save-as' ? { [SOURCE_PATH]: source.slice() } : {},
  });
  const previous = getSceneStore();
  let booted!: Booted;
  let store!: SceneStore;
  const openViewer = async () => {
    booted = await bootRealLoaderViewer();
    const { LayoutPlannerPlugin } = await import('../../src/plugins/layout-planner');
    booted.h.viewer.use(new LayoutPlannerPlugin());
    store = new SceneStore(booted.h.viewer);
    setSceneStore(store);
  };
  const dispose = () => {
    store?.dispose(); booted?.h.dispose();
    setSceneStore(previous!); project.restore();
  };
  try {
    await openViewer();
    if (kind === 'save-as') await store.openDocument(SOURCE_ID, { updateUrl: false, modeDecidedByCaller: true });
    else await store.openBuiltin(dataUrlOf(arrayBuffer(source)), 'First component save', { updateUrl: false });
    await booted!.h.viewer.whenSceneReady();
  } catch (error) { dispose(); throw error; }
  const currentRow = () => {
    const row = project.documents().find(d => d.id === store.openDocumentId);
    expect(row, 'save adopted a real manifest document').toBeDefined();
    return row!;
  };
  return {
    project, source,
    get store() { return store; },
    get viewer() { return booted!.h.viewer; },
    point: () => pointIn(booted!.h.viewer.currentModelRoot!),
    path: () => booted!.h.viewer.registry!.getPathForNode(pointIn(booted!.h.viewer.currentModelRoot!))!,
    row: currentRow,
    bytes: () => project.files.get(currentRow().path)!.slice(),
    async transition() {
      if (kind === 'save-as') await store.saveAs('Component copy');
      else expect(await store.save()).toBe('saved');
      return currentRow();
    },
    async reopen(id = currentRow().id) {
      store.dispose(); booted.h.dispose();
      await openViewer();
      await store.openDocument(id, { updateUrl: false, modeDecidedByCaller: true });
      await booted!.h.viewer.whenSceneReady();
    },
    dispose,
  };
}

export type ComponentSaveWorld = Awaited<ReturnType<typeof componentSaveWorld>>;
