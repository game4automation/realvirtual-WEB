// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SceneStore as SceneStoreType } from '../src/core/hmi/scene/scene-store';

const h = vi.hoisted(() => ({ store: null as SceneStoreType | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => h.store }));
// Only draft storage and graphics execution are stubbed. Both entry points use
// the real SceneStore, ProjectStore, FolderBackend and manifest reads.
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async () => null),
  writeSceneGlbBody: vi.fn(async () => ({ revision: 'rev1', target: 'opfs' as const })),
  dropSceneGlbBody: vi.fn(async () => {}),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));
vi.mock('../src/core/hmi/scene/rv-scene-executors', () => ({
  applyForward: vi.fn(async () => undefined),
  applyInverse: vi.fn(async () => undefined),
  writeUserDataField: vi.fn(), deleteUserDataField: vi.fn(), reapplySchemaForComponent: vi.fn(),
}));

import { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __resetRecentsSnapshot, readRecents } from '../src/core/project/rv-project-recents-store';
import { ProjectFolderLostError } from '../src/core/project/rv-project-folder-error';
import { McpProjectTools } from '../src/plugins/mcp-bridge/rv-mcp-project-tools';
import { asDirHandle, FakeDir, namedError } from './helpers/fake-fs-handles';
import { fakeGlb } from './helpers/fake-document-project';

const ID = 'doc_highbay';
const PATH = 'Hochregal.glb';
const MESSAGE = 'The project folder is lost or unreachable — re-link it (Projects > Add an existing project folder)';
let backend: FolderBackend;
let urlBefore: string;

async function fixture(availableModels: { url: string; label: string }[] = []) {
  const root = new FakeDir('customer');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_lost_open', name: 'Customer',
    documents: [{ id: ID, name: 'Hochregal', path: PATH }],
  }));
  const bytes = fakeGlb('Hochregal');
  root.seedBytes(PATH, bytes);
  backend = new FolderBackend(asDirHandle(root), { writable: true });
  const project = await backend.readManifest();
  expect(project).not.toBeNull();
  await backend.activate();
  // The same store seam as fake-document-project, with the real folder backend.
  Object.assign(getProjectStore(), { _backend: backend, _provider: backend, _project: project });
  const viewer = {
    availableModels, availablePublishedScenes: [],
    currentScene: null as RvScene | null,
    currentModelUrl: null, currentModelRoot: null, lastLoadResult: null,
    registry: {
      getGltfNodeNames: () => [], getGltfNodeIndex: () => -1,
      getPathForNode: () => null, getNode: () => null,
    },
    modes: { has: () => true, setMode: () => {}, activeMode: 'hmi', lockedMode: null },
    getPlugin: () => undefined, on: () => () => {},
    loadScene: vi.fn(async (scene: RvScene) => { viewer.currentScene = scene; }),
    loadEmptyScene: async () => {},
  };
  const typedViewer = viewer as unknown as ConstructorParameters<typeof SceneStore>[0];
  const store = h.store = new SceneStore(typedViewer);
  const tools = new McpProjectTools(() => typedViewer);
  return { root, bytes, viewer, store, tools };
}

beforeEach(() => {
  urlBefore = window.location.href;
  localStorage.clear();
  __resetRecentsSnapshot();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
});

afterEach(async () => {
  h.store?.dispose();
  h.store = null;
  await backend?.deactivate();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  localStorage.clear();
  __resetRecentsSnapshot();
  window.history.replaceState(window.history.state, '', urlBefore);
  vi.restoreAllMocks();
});

describe('LOP #939: web_document_open source selection', () => {
  it('opens the project document by id when its path also matches a built-in URL', async () => {
    const { store, tools } = await fixture([{ url: PATH, label: 'Demo' }]);
    const openDocument = vi.spyOn(store, 'openDocument');
    const openBuiltin = vi.spyOn(store, 'openBuiltin');

    const result = JSON.parse(await tools.webDocumentOpen(PATH));
    expect(result).toMatchObject({ opened: true, kind: 'document', id: ID });
    expect(openDocument).toHaveBeenCalledWith(ID, expect.objectContaining({ openContext: expect.objectContaining({ openId: expect.any(Number) }) }));
    expect(openBuiltin).not.toHaveBeenCalled();
  });

  it('opens a built-in by label when no project document matches', async () => {
    const builtin = { url: 'demo.glb', label: 'Demo' };
    const { store, tools } = await fixture([builtin]);
    const openDocument = vi.spyOn(store, 'openDocument');
    const openBuiltin = vi.spyOn(store, 'openBuiltin');

    const result = JSON.parse(await tools.webDocumentOpen(builtin.label));
    expect(result).toMatchObject({ opened: true, kind: 'builtin', ...builtin });
    expect(openBuiltin).toHaveBeenCalledWith(builtin.url, builtin.label, expect.objectContaining({ openContext: expect.objectContaining({ openId: expect.any(Number) }) }));
    expect(openDocument).not.toHaveBeenCalled();
  });
});

describe('LOP #517: document-open preflight and MCP parity (commands-mcp 1)', () => {
  it.each(['missing', 'unreadable'] as const)('UI openDocument refuses a %s project before loading or changing the workspace', async loss => {
    const { root, viewer, store } = await fixture();
    const before = store.getSnapshot();
    if (loss === 'missing') await root.removeEntry('project.json');
    else root.failures.fail({ point: 'read', name: 'project.json', error: namedError('NotAllowedError') });

    const opening = store.openDocument(ID);
    await expect(opening).rejects.toBeInstanceOf(ProjectFolderLostError);
    await expect(opening).rejects.toMatchObject({ code: 'project-folder-lost', message: MESSAGE });
    expect(viewer.loadScene).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
    expect(readRecents()).toEqual([]);
    expect(window.location.href).toBe(urlBefore);
    expect(root.childNames().sort()).toEqual(loss === 'missing' ? [PATH] : [PATH, 'project.json'].sort());
  });

  it.each([ID, 'published:Hochregal'])('web_document_open(%s) returns the shared code and text from the real open preflight', async address => {
    const { root, viewer, tools } = await fixture();
    await root.removeEntry('project.json');
    expect(JSON.parse(await tools.webDocumentOpen(address))).toEqual({
      opened: false, code: 'project-folder-lost', error: MESSAGE,
    });
    expect(viewer.loadScene).not.toHaveBeenCalled();
    expect(readRecents()).toEqual([]);
  });

  it.each(['ui', 'mcp'] as const)('an intact project still opens through %s with its identity, bytes and recents', async origin => {
    const { root, viewer, store, tools, bytes } = await fixture();
    if (origin === 'ui') await store.openDocument(ID);
    else expect(JSON.parse(await tools.webDocumentOpen(ID))).toMatchObject({
      opened: true, kind: 'document', id: ID, name: 'Hochregal', path: PATH,
    });
    expect(viewer.loadScene).toHaveBeenCalledTimes(1);
    expect(store.documentIdentity()).toMatchObject({ kind: 'document', documentId: ID, path: PATH });
    expect(store.getSnapshot().dirty).toBe(false);
    expect(readRecents()).toEqual([expect.objectContaining({ documentId: ID, backend: 'folder' })]);
    expect(new Uint8Array(await (await (await asDirHandle(root).getFileHandle(PATH)).getFile()).arrayBuffer())).toEqual(bytes);
    expect(root.childNames().sort()).toEqual([PATH, 'project.json'].sort());
  });

  it('web_document_open preserves unrelated load errors', async () => {
    const { viewer, tools } = await fixture();
    const failure = new Error('GLB parse failed');
    viewer.loadScene.mockRejectedValueOnce(failure);
    expect(JSON.parse(await tools.webDocumentOpen(ID))).toMatchObject({ opened: false, error: failure.message });
  });
});
