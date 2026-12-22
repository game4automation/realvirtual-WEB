// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Campaign B3 (05a). Drive the dashboard's acceptance, storage and reload paths
// without rendering ProjectsDashboardHost or replacing its manifest writer.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyDashboardTreeEdit, dashboardTreeMoveIO } from '../src/core/hmi/projects/dashboard-tree-move-io';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { renameOpenProjectDocument } from '../src/plugins/mcp-bridge/rv-rename-open-document';
import { forgetSavedRevisions, noteLoadedRevision } from '../src/core/editor/rv-save-document';
import { browserBlobIndexKey, browserManifestKey } from '../src/core/project/backends/browser-backend';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { __clearDraftStoresForTests, clearDocumentDraft, loadDocumentDraft, saveDocumentDraft, rootFrame } from '../src/core/ops/rv-document-drafts';
import { editorCopy } from './helpers/editor-copy';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { createDocument } from '../src/core/project/rv-document-ops';
import { buildProjectTree, canRenameInTree, planTreeMove } from '../src/core/project/rv-project-tree';
import { buildDashboardTree } from '../src/core/project/rv-project-tree-sources';
import { applyTreeMove } from '../src/core/project/rv-project-tree-move';
import { mcpTreeMoveIO } from '../src/plugins/mcp-bridge/rv-mcp-project-tree';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import { fakeGlb } from './helpers/fake-document-project';
import { asDirHandle, FakeDir } from './helpers/fake-fs-handles';

vi.mock('../src/core/editor/rv-asset-glb-export', () => ({
  exportAssetGlb: async () => fakeGlb('edited').buffer,
}));

vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: async () => ({ glb: fakeGlb('local edit'), warnings: [], writtenReferences: [] }),
  makeRegistryBakeResolver: () => ({}),
  bakeRequiresFullPath: () => false,
}));

function makeScenes() {
  const viewer = {
    availableModels: [], availablePublishedScenes: [], currentScene: null,
    currentModelUrl: null, currentModelRoot: null, lastLoadResult: null,
    registry: { getGltfNodeNames: () => [], getGltfNodeIndex: () => -1, getPathForNode: () => null, getNode: () => null },
    modes: { has: () => true, setMode() {} }, getPlugin: () => undefined,
    loadScene: vi.fn(async () => {}), loadEmptyScene: async () => {},
  };
  return new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
}

beforeEach(async () => {
  resetProjectStore();
  localStorage.clear();
  await clearAllBlobs();
});

afterEach(async () => {
  setOpenDocumentBase(null);
  await __clearDraftStoresForTests();
  await getProjectStore().closeProject();
  resetProjectStore();
  localStorage.clear();
  await clearAllBlobs();
});

it.each(['dashboard tree', 'dashboard tree without scene store', 'MCP', 'card'])(
  '%s reports failed source cleanup and reopens the next editor save by ID', async route => {
    const store = getProjectStore();
    expect(await store.openWorkspaceProject()).toBe(true);
    const backend = store.getBackend()!;
    const original = fakeGlb('original');
    const alpha = await createDocument(store, 'Alpha', { bytes: original, extra: { custom: 42 } });
    const project = store.getProject()!;
    const scenes = makeScenes();
    const remove = vi.spyOn(backend, 'deleteDocument').mockRejectedValueOnce(new Error('permission revoked'));
    try {
      await scenes.openDocument(alpha.documentId, { background: true });
      const editor = editorCopy(scenes.documentIdentity()!);
      await noteLoadedRevision(backend, alpha.relPath);
      const failure = /Alpha\.glb.*could not be removed.*permission revoked.*rename was cancelled.*Beta\.glb/i;
      if (route === 'MCP') {
        expect(await renameOpenProjectDocument(editor.doc as never, 'Beta')).toEqual({
          error: expect.stringMatching(failure),
        });
      } else if (route === 'card') {
        await expect(scenes.rename(alpha.documentId, 'Beta')).rejects.toThrow(failure);
      } else {
        const roots = buildProjectTree(buildDashboardTree({
          project: { id: project.id, name: project.name, writable: true, documents: project.documents! },
        }).roots);
        const path = `${project.id}/Alpha.glb`;
        const plan = planTreeMove(roots, path, canRenameInTree(roots, path, 'Beta'));
        await expect(applyDashboardTreeEdit(dashboardTreeMoveIO(store)!, plan,
          route === 'dashboard tree' ? scenes : null)).rejects.toThrow(failure);
      }
      expect(remove).toHaveBeenCalledWith(alpha.relPath);
      for (const manifest of [store.getProject(), await backend.readManifest()]) {
        expect(manifest?.documents).toEqual(project.documents);
      }
      expect(scenes.documentIdentity()).toEqual(editor.doc.base);
      expect(editor.doc.base).toEqual(documentBase(alpha.documentId, 'Alpha', alpha.relPath, project.id));
      expect((await backend.readDocument('Beta.glb'))?.bytes).toEqual(original);
      expect(await editor.saveInPlace()).toMatchObject({ kind: 'saved', copied: false, relPath: alpha.relPath });
      await store.rescanDocuments();
      const reopened = makeScenes();
      try {
        await reopened.openDocument(alpha.documentId, { background: true });
        const identity = reopened.documentIdentity();
        expect(identity).toEqual(editor.doc.base);
        if (identity?.kind !== 'document') throw new Error('Missing document identity');
        expect((await backend.readDocument(identity.path))?.bytes).toEqual(fakeGlb('edited'));
      } finally { reopened.dispose(); }
    } finally { remove.mockRestore(); forgetSavedRevisions(backend.id); scenes.dispose(); }
  },
);

it.each(['card', 'MCP', 'tree'].flatMap(route =>
  ['success', 'cleanup failure after unlink'].map(outcome => ({ route, outcome })),
))(
  '$route keeps the committed path and conflicts on a later edit to Beta ($outcome)', async ({ route, outcome }) => {
    const store = getProjectStore();
    expect(await store.openWorkspaceProject()).toBe(true);
    const backend = store.getBackend()!;
    const alpha = await createDocument(store, 'Alpha', { bytes: fakeGlb('original') });
    const scenes = makeScenes();
    const unlink = backend.deleteDocument.bind(backend);
    const remove = vi.spyOn(backend, 'deleteDocument');
    const fails = outcome !== 'success';
    if (fails) remove.mockImplementationOnce(async ref => {
      await unlink(ref);
      throw new Error('cleanup failed');
    });
    const previous = getSceneStore();
    try {
      await scenes.openDocument(alpha.documentId, { background: true });
      const original = (await backend.readDocument(alpha.relPath))!;
      expect(scenes.documentExportFacts().revision).toBe(original.revision);
      const failure = /cleanup failed.*could not restore.*Beta\.glb/i;
      const editor = editorCopy(scenes.documentIdentity()!);
      if (route === 'MCP') {
        setSceneStore(scenes);
        await noteLoadedRevision(backend, alpha.relPath);
        const result = await renameOpenProjectDocument(editor.doc as never, 'Beta');
        expect(result).toEqual(fails ? { error: expect.stringMatching(failure) } : { ok: true });
        expect(editor.doc.base).toEqual(scenes.documentIdentity());
      } else if (route === 'tree') {
        const project = store.getProject()!;
        const roots = buildProjectTree(buildDashboardTree({
          project: { id: project.id, name: project.name, writable: true, documents: project.documents! },
        }).roots);
        const path = `${project.id}/Alpha.glb`;
        const plan = planTreeMove(roots, path, canRenameInTree(roots, path, 'Beta'));
        const move = applyTreeMove(dashboardTreeMoveIO(store)!, plan);
        if (fails) await expect(move).rejects.toThrow(failure);
        else {
          await move;
          scenes.adoptDocumentRename();
        }
      } else {
        const rename = scenes.rename(alpha.documentId, 'Beta');
        if (fails) await expect(rename).rejects.toThrow(failure);
        else await rename;
      }
      const beta = documentBase(alpha.documentId, 'Beta', 'Beta.glb', store.getProject()!.id);
      // A rejected tree edit skips the host's adoption. Save consults the committed row itself.
      if (route !== 'tree' || !fails) expect(scenes.documentIdentity()).toEqual(beta);
      expect((await backend.readManifest())?.documents).toMatchObject([{ id: alpha.documentId, path: 'Beta.glb' }]);
      expect(await backend.readDocument(alpha.relPath)).toBeNull();
      expect((await backend.readDocument('Beta.glb'))?.bytes).toEqual(fakeGlb('original'));
      const other = fakeGlb('another writer');
      const changed = await backend.writeDocument('Beta.glb', other, { expectedRevision: original.revision });
      await scenes.applyOp({
        id: 'op_1', ts: Date.now(), schemaV: 1, kind: 'setField',
        nodePath: 'original', componentType: 'Drive', fieldName: 'TargetSpeed', value: 1, prev: 0,
      } as never);
      await expect(scenes.save()).rejects.toMatchObject({
        name: 'SceneRevisionConflictError', relPath: 'Beta.glb', expected: original.revision, actual: changed.revision,
      });
      expect(scenes.documentIdentity()).toEqual(beta);
      if (route === 'MCP') expect(await editor.saveInPlace()).toMatchObject({ kind: 'conflict' });
      expect((await backend.readDocument('Beta.glb'))?.bytes).toEqual(other);
      expect(await backend.readDocument(alpha.relPath)).toBeNull();
    } finally {
      setSceneStore(previous!);
      remove.mockRestore();
      forgetSavedRevisions(backend.id);
      scenes.dispose();
    }
  },
);

it.each(['Save as', 'card rename', 'tree rename'])(
  'browser manifest quota failure preserves identity, draft and source during %s', async action => {
    const store = getProjectStore();
    expect(await store.openWorkspaceProject()).toBe(true);
    const backend = store.getBackend()!;
    const bytes = fakeGlb('original');
    const alpha = await createDocument(store, 'Alpha', { bytes });
    const project = store.getProject()!;
    const base = documentBase(alpha.documentId, alpha.name, alpha.relPath, project.id);
    const frame = rootFrame(project.id, 'editor');
    await saveDocumentDraft({
      frame, shell: { id: 'editor', name: alpha.name, base, createdAt: 1 }, ops: [], savedAt: 2,
    });
    expect(await loadDocumentDraft(frame)).not.toBeNull();
    const set = Storage.prototype.setItem;
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === browserManifestKey(project.id)) throw new DOMException('Full', 'QuotaExceededError');
      set.call(this, key, value);
    });
    const scenes = makeScenes();
    try {
      if (action === 'Save as') {
        const editor = editorCopy(base);
        // The real markSaved clears the unbound editor's recovery frame.
        editor.doc.markSaved.mockImplementation(async () => clearDocumentDraft(frame));
        expect(await editor.save()).toMatchObject({ kind: 'error', message: expect.stringMatching(/storage/i) });
        expect(editor.doc.markSaved).not.toHaveBeenCalled();
        expect(editor.doc.base).toBe(base);
        expect(editor.doc.dirty).toBe(true);
      } else {
        const roots = buildProjectTree(buildDashboardTree({
          project: { id: project.id, name: project.name, writable: true, documents: project.documents! },
        }).roots);
        const path = `${project.id}/Alpha.glb`;
        const plan = planTreeMove(roots, path, canRenameInTree(roots, path, 'Beta'));
        await expect(applyDashboardTreeEdit(dashboardTreeMoveIO(store)!, plan,
          action === 'card rename' ? scenes : null)).rejects.toThrow(/storage/i);
      }
      expect(store.getProject()?.documents).toEqual(project.documents);
      expect((await backend.readManifest())?.documents).toEqual(project.documents);
      expect((await backend.readDocument(alpha.relPath))?.bytes).toEqual(bytes);
      expect(await loadDocumentDraft(frame)).toMatchObject({ shell: { base } });
    } finally { storage.mockRestore(); scenes.dispose(); }
  },
);

it.each(['dashboard', 'MCP'])(
  '%s refuses a stale move when the same ID moved during the copy', async route => {
    const store = getProjectStore();
    expect(await store.openWorkspaceProject()).toBe(true);
    const backend = store.getBackend()!;
    const original = fakeGlb('original');
    const alpha = await createDocument(store, 'Alpha', { bytes: original });
    const project = store.getProject()!;
    const roots = buildProjectTree(buildDashboardTree({
      project: { id: project.id, name: project.name, writable: true, documents: project.documents! },
    }).roots);
    const path = `${project.id}/Alpha.glb`;
    const plan = (name: string) => planTreeMove(roots, path, canRenameInTree(roots, path, name));
    const io = (route === 'dashboard' ? dashboardTreeMoveIO(store) : mcpTreeMoveIO(store))!;
    const copy = io.writeBytes;
    io.writeBytes = async (target, blob) => {
      await copy(target, blob);
      await applyTreeMove(mcpTreeMoveIO(store)!, plan('Gamma'));
      const current = await backend.readDocument('Gamma.glb');
      await backend.writeDocument('Gamma.glb', fakeGlb('new edit'), { expectedRevision: current!.revision });
      await backend.writeDocument('Alpha.glb', fakeGlb('reused path'), { expectedRevision: 'create' });
    };

    await expect(applyTreeMove(io, plan('Beta'))).rejects.toThrow(/conflict.*Alpha\.glb.*Gamma\.glb.*Beta\.glb/i);
    for (const manifest of [store.getProject(), await backend.readManifest()]) {
      expect(manifest?.documents).toEqual([expect.objectContaining({ id: alpha.documentId, path: 'Gamma.glb' })]);
    }
    expect((await backend.readDocument('Gamma.glb'))?.bytes).toEqual(fakeGlb('new edit'));
    expect((await backend.readDocument('Alpha.glb'))?.bytes).toEqual(fakeGlb('reused path'));
    expect((await backend.readDocument('Beta.glb'))?.bytes).toEqual(original);
  },
);

it.each(['browser', 'folder', 'browser without scene store'] as const)(
  'grid rename keeps the original ID readable across reload (%s)', async kind => {
    const dir = new FakeDir('Rename');
    dir.seedText('project.json', JSON.stringify({ schemaVersion: 3, id: 'prj_rename', name: 'Rename', documents: [] }));
    const open = () => kind === 'folder'
      ? getProjectStore().openProjectFolder(asDirHandle(dir), { skipPermissionRequest: true })
      : getProjectStore().openWorkspaceProject();
    expect(await open()).toBe(true);
    const store = getProjectStore();
    const originalBackend = store.getBackend()!;
    const bytes = fakeGlb('Alpha content');
    const alpha = await createDocument(store, 'Alpha', { bytes, extra: { aliases: ['legacy_alpha'], custom: 42 } });
    const other = await createDocument(store, 'Gamma', { bytes: fakeGlb('Other content') });
    const project = store.getProject()!;
    const roots = buildProjectTree(buildDashboardTree({
      project: { id: project.id, name: project.name, writable: true, documents: project.documents! },
    }).roots);
    const path = `${project.id}/Alpha.glb`;
    const plan = planTreeMove(roots, path, canRenameInTree(roots, path, 'Beta'));
    const scenes = kind === 'browser without scene store' ? null : makeScenes();
    const rename = scenes && vi.spyOn(scenes, 'rename');
    const io = dashboardTreeMoveIO(store)!;
    if (!scenes) {
      // A newer change landed after the tree planned its move. The queued
      // manifest update must retain the other row's new fields.
      const copy = io.writeBytes;
      io.writeBytes = async (path, blob) => {
        await copy(path, blob);
        await store.applyManifestDelta(current => ({
          ...current, documents: current.documents!.map(row =>
            row.id === other.documentId ? { ...row, concurrent: true } : row),
        }));
      };
    }
    try {
      const outcome = await applyDashboardTreeEdit(io, plan, scenes);
      expect(outcome.destination).toBe('Beta.glb');
      if (rename) expect(rename).toHaveBeenCalledWith(alpha.documentId, 'Beta');
    } finally { scenes?.dispose(); }

    // Before any scan can try to repair a missing row, check both durable stores.
    const expected = { id: alpha.documentId, path: 'Beta.glb', name: 'Beta', aliases: ['legacy_alpha'], custom: 42 };
    expect((await originalBackend.readManifest())!.documents).toContainEqual(expect.objectContaining(expected));
    expect((await originalBackend.statDocuments()).map(stat => stat.path)).not.toContain('Alpha.glb');
    await store.rescanDocuments();
    await store.closeProject();
    resetProjectStore();
    expect(await open()).toBe(true);
    const reloaded = getProjectStore();
    const backend = reloaded.getBackend()!;
    expect(backend).not.toBe(originalBackend);
    const rows = (await backend.readManifest())!.documents!;
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === alpha.documentId)).toMatchObject(expected);
    expect(rows.find(row => row.id === other.documentId)).toMatchObject({
      path: 'Gamma.glb', ...(!scenes ? { concurrent: true } : {}),
    });
    expect(rows.some(row => row.path === 'Alpha.glb' || row.missingSince)).toBe(false);
    expect((await backend.listDocuments()).map(row => row.path).sort()).toEqual(['Beta.glb', 'Gamma.glb']);
    const files = await backend.listAllFiles!();
    expect(files).toContain('Beta.glb');
    expect(files).not.toContain('Alpha.glb');
    const paths = (await backend.statDocuments()).map(stat => stat.path);
    expect(paths).toContain('Beta.glb');
    expect(paths).not.toContain('Alpha.glb');
    if (kind !== 'folder') {
      const index = JSON.parse(localStorage.getItem(browserBlobIndexKey(project.id))!);
      expect(Object.keys(index).sort()).toEqual(['Beta.glb', 'Gamma.glb']);
    }
    expect(await backend.readDocument('Alpha.glb')).toBeNull();
    expect((await backend.readDocument('Beta.glb'))?.bytes).toEqual(bytes);
    const reopened = makeScenes();
    try {
      await reopened.openDocument(alpha.documentId, { background: true });
      expect(reopened.documentIdentity()).toMatchObject({ kind: 'document', documentId: alpha.documentId, path: 'Beta.glb' });
    } finally { reopened.dispose(); }
  },
);
