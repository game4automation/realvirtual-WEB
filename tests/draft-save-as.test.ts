// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { minimalBaseGlb } from './helpers/glb-fixture';

const h = vi.hoisted(() => ({
  scene: null as import('../src/core/hmi/scene/scene-store').SceneStore | null,
  bodies: new Map<string, Uint8Array>(),
  revision: 0,
  bodyWriteGate: null as null | { entered(): void; wait: Promise<void> },
}));

// Keep the command's create path real; replace only its dashboard open adapter.
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => h.scene }));
vi.mock('../src/core/hmi/projects/ProjectsDashboardHost', () => ({ openDocumentAsWorkingScene: vi.fn() }));
vi.mock('../src/core/hmi/projects/open-recent-entry', () => ({
  openProjectDocument: async (target: { documentId: string }) => {
    await h.scene!.openDocument(target.documentId);
    return 'opened';
  },
}));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: async (slot: string) => {
    const glb = h.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' } : null;
  },
  writeSceneGlbBody: async (write: { sceneId: string; glb: Uint8Array }) => {
    const gate = h.bodyWriteGate;
    if (gate) { gate.entered(); await gate.wait; }
    h.bodies.set(write.sceneId, write.glb);
    return { revision: `rev-${++h.revision}`, target: 'opfs' };
  },
  dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
  sceneGlbBodyRevision: async () => null,
}));
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: async () => ({ glb: new Uint8Array(minimalBaseGlb('saved')), warnings: [], writtenReferences: [] }),
  makeRegistryBakeResolver: () => ({}),
  bakeRequiresFullPath: () => false,
}));
vi.mock('../src/core/hmi/scene/rv-scene-executors', () => ({
  applyForward: async () => undefined, applyInverse: async () => undefined,
  writeUserDataField: () => {}, deleteUserDataField: () => {}, reapplySchemaForComponent: () => {},
}));

import { newDraft } from '../src/core/drafts/draft-body';
import { draftRowsOf } from '../src/core/drafts/drafts-verbs';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { dropSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { getOpenDocumentBase, setActiveAssetContext, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import type { AssetBase } from '../src/core/editor/rv-asset-document';
import { saveDocument } from '../src/core/editor/rv-save-document';
import { ProjectStore, getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { createDocument } from '../src/core/project/rv-document-ops';
import type { RvProject } from '../src/core/project/rv-project-types';
import type { RvDocument } from '../src/core/ops/rv-document';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';

function makeViewer() {
  const viewer = {
    documentOpenId: 1,
    availableModels: [], availablePublishedScenes: [],
    currentScene: null as RvScene | null, currentModelUrl: null, currentModelRoot: null,
    lastLoadResult: null,
    registry: {
      getGltfNodeNames: () => [], getGltfNodeIndex: () => -1,
      getPathForNode: () => null, getNode: () => null, getComponentsAt: () => [],
    },
    modes: { has: () => true, setMode: () => {}, lockedMode: null },
    getPlugin: () => undefined,
    loadScene: async (scene: RvScene) => { viewer.currentScene = scene; },
    loadEmptyScene: async () => { viewer.currentScene = null; },
    emit: vi.fn(),
  };
  return viewer;
}

let project: FakeDocumentProject;
let store: SceneStore;
let viewer: ReturnType<typeof makeViewer>;
let urlBefore: string;

async function openDraft() {
  return newDraft(viewer as unknown as Parameters<typeof newDraft>[0]);
}

async function edit(value: number) {
  await store.applyOp({
    id: `edit-${value}`, ts: Date.now(), schemaV: 1, kind: 'setField',
    nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed', value, prev: 0,
  });
}

beforeEach(() => {
  urlBefore = window.location.href;
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  clearSceneMutationListeners();
  clearAllProblems();
  setDraftScope(null);
  setOpenDocumentBase(null);
  resetProjectStore();
  h.bodies.clear();
  h.revision = 0;
  h.bodyWriteGate = null;
  vi.mocked(dropSceneGlbBody).mockClear();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(minimalBaseGlb(), { status: 200 }));
  project = installFakeDocumentProject({ id: 'workspace-default' });
  viewer = makeViewer();
  store = h.scene = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
  vi.spyOn(getProjectStore(), 'guardPlannerArrival').mockResolvedValue(true);
});

afterEach(async () => {
  await getProjectStore().rescanDocuments();
  store.dispose();
  vi.restoreAllMocks();
  project.restore();
  h.scene = null;
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  clearSceneMutationListeners();
  clearAllProblems();
  setOpenDocumentBase(null);
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('Save As on a browser draft', () => {
  it('forwards preserveDocumentOpen through a project row to the workspace', async () => {
    const draft = await openDraft();
    const load = vi.spyOn(viewer, 'loadScene');
    await store.openScene(draft.documentId, { preserveDocumentOpen: true });
    expect((load.mock.calls.at(-1) as unknown[])?.[2]).toMatchObject({ preserveDocumentOpen: true });
  });

  it('moves the bound return target to Factory when saving a copy', async () => {
    await openDraft();
    const binding = store.beginProjectionHandover()!;
    binding.setAuthoredSource(async () => minimalBaseGlb());
    const id = await store.saveAs('Factory');
    expect(binding.base).toMatchObject({ documentId: id, name: 'Factory' });
    binding.release();
  });

  it('creates the named copy in the root before retiring the draft, with no dashboard ghost after reload', async () => {
    Object.assign(project.project(), { customMetadata: { owner: 'customer' } });
    const draft = await openDraft();
    const originalBytes = project.files.get(draft.path)!.slice();
    // Populate the captured dashboard rows as well as the live manifest.
    await getProjectStore().rescanDocuments();
    expect(draftRowsOf(project.project()).map(row => row.id)).toEqual([draft.documentId]);

    const writing = project.backend as typeof project.backend & { writeManifest(next: RvProject): Promise<void> };
    const writeManifest = writing.writeManifest.bind(writing);
    const manifests: string[][] = [];
    vi.spyOn(writing, 'writeManifest').mockImplementation(async next => {
      for (const row of next.documents ?? []) expect(project.files.get(row.path)?.byteLength).toBeGreaterThan(0);
      manifests.push((next.documents ?? []).map(row => row.id));
      await writeManifest(next);
    });
    const snapshots: string[][] = [];
    const unsubscribe = getProjectStore().subscribe(() => {
      snapshots.push(getProjectStore().getSnapshot().documents.map(row => row.id));
    });
    try {
      const id = await store.saveAs('Cell A');
      expect(id).not.toBe(draft.documentId);
      expect(project.documents()).toEqual([expect.objectContaining({ id, name: 'Cell A', path: 'Cell A.glb' })]);
      expect(project.files.has(draft.path)).toBe(false);
      expect(project.files.get('.trash/Untitled.glb')).toEqual(originalBytes);
      expect(project.writes.slice(-2)).toEqual([
        { relPath: 'Cell A.glb', expected: null }, { relPath: '.trash/Untitled.glb', expected: null },
      ]);
      expect(manifests).toContainEqual([draft.documentId, id]);
      expect(manifests.at(-1)).toEqual([id]);
      expect(draftRowsOf(project.project())).toEqual([]);
      expect(dropSceneGlbBody).toHaveBeenCalledWith(`draft/${draft.documentId}`);
      expect(snapshots.at(-1)).toEqual([id]);
      expect(store.getSnapshot().saved).toMatchObject({ id, name: 'Cell A' });
      expect(store.documentIdentity()).toMatchObject({ documentId: id, path: 'Cell A.glb', name: 'Cell A' });
      expect(getOpenDocumentBase()).toMatchObject({ documentId: id, name: 'Cell A' });
      expect(viewer.currentScene).toMatchObject({ id, name: 'Cell A' });
      expect(new URL(window.location.href).searchParams.get('doc')).toBe(id);
      expect(viewer.emit).toHaveBeenCalledWith('document-saved', { documentId: id, relPath: 'Cell A.glb' });

      await getProjectStore().rescanDocuments();
      expect(getProjectStore().getSnapshot().documents.map(row => row.id)).toEqual([id]);
      const reloaded = new ProjectStore();
      await reloaded.replaceManifest((await project.backend.readManifest())!);
      expect(reloaded.getProject()).toMatchObject({ customMetadata: { owner: 'customer' } });
      expect(reloaded.getProject()?.documents).toEqual(project.documents());
      expect(draftRowsOf(reloaded.getProject())).toEqual([]);
      expect(reloaded.getSnapshot().documents.map(row => row.id)).toEqual([id]);
    } finally { unsubscribe(); }
  });

  it('moves an editor bound to the draft onto the named copy, so its next Save writes the copy (field finding 10.12.)', async () => {
    const draft = await openDraft();
    const editor = {
      isBound: true, name: 'Untitled', lockOwner: null,
      base: store.documentIdentity()!,
      tryLock: () => ({ kind: 'save', token: Symbol('stub'), generation: 1 }),
      unlock: () => {},
      adoptSavedAsCopy(base: Extract<AssetBase, { kind: 'document' }>) { this.base = base; this.name = base.name; },
    };
    expect(editor.base).toMatchObject({ kind: 'document', documentId: draft.documentId });
    setActiveAssetContext({ viewer, doc: editor } as never);
    try {
      const id = await store.saveAs('Cell A');
      expect(editor.base).toEqual({ kind: 'document', projectId: 'workspace-default', documentId: id, name: 'Cell A', path: 'Cell A.glb' });
      await edit(7);
      const writesBefore = project.writes.length;
      const result = await saveDocument(viewer as never, editor as never);
      expect(result).toMatchObject({ kind: 'saved', base: { documentId: id } });
      expect(project.writes.slice(writesBefore).map(w => w.relPath)).toContain('Cell A.glb');
      expect(project.documents().map(row => row.id)).toEqual([id]);
      expect(store.getSnapshot().dirty).toBe(false);
    } finally { setActiveAssetContext(null); }
  });

  it.each(['folder', 'drafts-named-folder'])('keeps a normal document beside its source (%s)', async kind => {
    const folder = kind === 'folder' ? 'Cells' : 'Drafts';
    if (kind === 'drafts-named-folder') project.project().id = 'another-project';
    const source = await createDocument(getProjectStore(), 'Original', { folder });
    const originalBytes = project.files.get(source.relPath)!.slice();
    await store.openDocument(source.documentId);
    const id = await store.saveAs('Cell A');
    expect(id).not.toBe(source.documentId);
    expect(project.documents().map(row => row.path)).toEqual([source.relPath, `${folder}/Cell A.glb`]);
    expect(project.files.get(source.relPath)).toEqual(originalBytes);
    expect([...project.files.keys()].some(path => path.startsWith('.trash/'))).toBe(false);
  });

  it.each(['trash write', 'source removal', 'manifest update'])('keeps the copy saved and the draft available after a failed %s', async failure => {
    const draft = await openDraft();
    const originalBytes = project.files.get(draft.path)!.slice();
    if (failure === 'trash write') {
      const write = project.backend.writeDocument.bind(project.backend);
      vi.spyOn(project.backend, 'writeDocument').mockImplementation(async (ref, bytes, opts) => {
        if (typeof ref === 'string' && ref.startsWith('.trash/')) throw new Error('Storage unavailable');
        return write(ref, bytes, opts);
      });
    } else if (failure === 'source removal') {
      vi.spyOn(project.backend, 'deleteDocument').mockRejectedValue(new Error('Storage unavailable'));
    } else {
      const writing = project.backend as typeof project.backend & { writeManifest(next: RvProject): Promise<void> };
      const writeManifest = writing.writeManifest.bind(writing);
      vi.spyOn(writing, 'writeManifest').mockImplementation(async next => {
        if (!next.documents?.some(row => row.id === draft.documentId)) throw new Error('Storage unavailable');
        await writeManifest(next);
      });
    }
    const id = await store.saveAs('Cell A');
    expect(project.files.has('Cell A.glb')).toBe(true);
    expect(project.files.get(draft.path)).toEqual(originalBytes);
    expect(project.documents().map(row => row.id)).toEqual([draft.documentId, id]);
    expect(draftRowsOf(project.project()).map(row => row.id)).toEqual([draft.documentId]);
    expect((await project.backend.readManifest())?.documents?.map(row => row.id)).toEqual([draft.documentId, id]);
    expect(dropSceneGlbBody).not.toHaveBeenCalledWith(`draft/${draft.documentId}`);
    expect(store.getSnapshot().saved).toMatchObject({ id, name: 'Cell A' });
    expect(getProblems()).toContainEqual(expect.objectContaining({
      code: 'draft-save-as-retire', severity: 'warning', detail: expect.stringContaining('Cell A'),
    }));
  });

  it('does not retire the draft when writing the copy fails', async () => {
    const draft = await openDraft();
    vi.spyOn(project.backend, 'writeDocument').mockRejectedValue(new Error('Storage full'));
    await expect(store.saveAs('Cell A')).rejects.toThrow('Storage full');
    expect(project.files.has(draft.path)).toBe(true);
    expect(project.documents().map(row => row.id)).toEqual([draft.documentId]);
    expect([...project.files.keys()].some(path => path.startsWith('.trash/'))).toBe(false);
  });

  it('finishes an in-flight autosave before retiring its source slot', async () => {
    const draft = await openDraft();
    await edit(10);
    let release!: () => void;
    let entered!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    h.bodyWriteGate = { entered, wait: new Promise<void>(resolve => { release = resolve; }) };
    const autosave = (store as unknown as { _autosaveBody(): Promise<void> })._autosaveBody();
    let saving: Promise<string> | undefined;
    try {
      await writing;
      const cancel = vi.spyOn(store as unknown as { _cancelAutosave(): void }, '_cancelAutosave');
      saving = store.saveAs('Cell A');
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
      expect(project.files.has('Cell A.glb')).toBe(false);
      release();
      await autosave;
      const id = await saving;
      expect(h.bodies.has(`draft/${draft.documentId}`)).toBe(false);
      expect(store.getSnapshot().saved?.id).toBe(id);
    } finally { release(); h.bodyWriteGate = null; await autosave; await saving?.catch(() => {}); }
  });

  it('keeps the existing Save As history floor and subsequent undo on the named copy', async () => {
    const draft = await openDraft();
    await edit(10);
    expect(store.getSnapshot().canUndo).toBe(true);
    const doc = (store as unknown as { _doc: RvDocument })._doc;
    const history = doc.captureHistory();
    const id = await store.saveAs('Cell A');
    expect(doc.captureHistory().ops).toEqual(history.ops);
    expect(doc.baselineFloor).toBe(history.ops.length);
    expect(store.getSnapshot().canUndo).toBe(false);
    await edit(20);
    expect(store.getSnapshot().canUndo).toBe(true);
    await store.undo();
    expect(store.getSnapshot()).toMatchObject({ dirty: false, canRedo: true, saved: { id } });
    await store.redo();
    expect(store.documentIdentity()).toMatchObject({ documentId: id, path: 'Cell A.glb' });
    expect(project.documents().map(row => row.id)).toEqual([id]);
    expect(project.files.has(draft.path)).toBe(false);
  });

  it('holds the document queue through retirement so subsequent edits belong to the copy', async () => {
    await openDraft();
    let release!: () => void;
    let entered!: () => void;
    const retiring = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const write = project.backend.writeDocument.bind(project.backend);
    vi.spyOn(project.backend, 'writeDocument').mockImplementation(async (ref, bytes, opts) => {
      if (typeof ref === 'string' && ref.startsWith('.trash/')) { entered(); await gate; }
      return write(ref, bytes, opts);
    });
    const saving = store.saveAs('Cell A');
    let queuedEdit: Promise<void> | undefined;
    try {
      await retiring;
      let edited = false;
      queuedEdit = edit(20).then(() => { edited = true; });
      await Promise.resolve();
      expect(edited).toBe(false);
      release();
      const id = await saving;
      await queuedEdit;
      expect(store.getSnapshot()).toMatchObject({ dirty: true, canUndo: true, saved: { id } });
      expect(project.documents().map(row => row.id)).toEqual([id]);
    } finally { release(); await saving.catch(() => {}); await queuedEdit?.catch(() => {}); }
  });
});
