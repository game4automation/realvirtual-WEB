// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CONNECT production write targets (E26): overwrite saves, create-only move destinations. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { applyTreeMove } from '../src/core/project/rv-project-tree-move';
import type { TreeMovePlan } from '../src/core/project/rv-project-tree';
import { dashboardTreeMoveIO } from '../src/core/hmi/projects/dashboard-tree-move-io';
import { mcpTreeMoveIO } from '../src/plugins/mcp-bridge/rv-mcp-project-tree';
import { writeSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { SceneRevisionConflictError } from '../src/core/project/rv-scene-record';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { replaceDocument, type ReplaceDeps } from '../src/plugins/mcp-bridge/rv-document-replace';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { finishDocumentSave } from '../src/core/editor/rv-finish-document-save';
import { getProblem, clearProblem } from '../src/core/hmi/problems-store';

const enc = (s: string) => new TextEncoder().encode(s);
let server: InMemoryConnectServer;
let root: FakeDir;

beforeEach(async () => {
  localStorage.clear();
  resetProjectStore();
  root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [{ id: 'doc_a', path: 'models/a.glb', name: 'A' }],
  }, null, 2));
  root.seedDir('models').seedBytes('a.glb', enc('source bytes'));
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  _setConnectFolderClientForTests(clientFor(server));
  expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
});

afterEach(async () => {
  clearProblem('project-list-save:doc_a');
  await getProjectStore().closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

const PLAN = {
  from: 'models/a.glb', to: 'models/b.glb', rootId: '', documentId: 'doc_a', rewritesDocsIndex: false, descendants: [],
} as unknown as TreeMovePlan;

describe.each([
  ['dashboard', () => dashboardTreeMoveIO(getProjectStore())],
  ['web_project_tree', () => mcpTreeMoveIO(getProjectStore())],
] as const)('tree move through the %s IO (rework 2)', (_name, ioOf) => {
  it('a destination created after the move checked the name: conflict, nothing overwritten, source untouched', async () => {
    server.beforeMutation = async ({ method, path }) => {
      if (method === 'PUT' && path === 'models/b.glb') (await root.getDirectoryHandle('models')).seedBytes('b.glb', enc("B's file"));
    };
    await expect(applyTreeMove(ioOf()!, PLAN)).rejects.toBeInstanceOf(SceneRevisionConflictError);
    const models = await root.getDirectoryHandle('models');
    expect(await models.readText('b.glb')).toBe("B's file");
    expect(await models.readText('a.glb')).toBe('source bytes');
    expect(server.requests('DELETE')).toEqual([]);
  });
});

describe('scene GLB body write without a revision (rework 2)', () => {
  it('MCP replace deliberately overwrites and updates the thumbnail manifest after an outside change', async () => {
    const store = getProjectStore();
    const backend = store.getBackend()!;
    await store.setDocumentThumbnail('doc_a', '.thumbnails/doc_a.12345678.png');
    let foreign: string | null = null;
    server.afterCommit = ({ path }) => {
      if (path !== 'models/a.glb') return;
      foreign = JSON.stringify({ ...store.getProject()!, name: 'Foreign after replace PUT' });
      root.seedText('project.json', foreign);
    };
    const deps: ReplaceDeps = {
      sessionId: () => 'connect-replace-thumbnail', activeProjectId: () => 'prj_cell', backend: () => backend,
      findDocument: () => ({ id: 'doc_a', path: 'models/a.glb', name: 'A' }), pageOrigin: () => server.pageOrigin,
      fetchStaged: async () => { throw new Error('uses in-page bytes'); }, validateGlb: async () => {},
      hasDraft: async () => false, editorHolds: () => false, openTarget: () => null, openHost: () => null,
      invalidate: async () => 0, placementsMissing: () => 0, whenSettled: async () => {},
      reportFailure: () => {}, clearFailure: () => {},
      finishSave: async () => finishDocumentSave({
        viewer: null, store, backend, documentId: 'doc_a', relPath: 'models/a.glb', render: false,
      }),
    };
    const result = await replaceDocument({
      operationId: 'connect-replace-thumbnail', projectId: 'prj_cell', documentId: 'doc_a',
      bytes: enc('replacement body'), expectedRevision: 'any',
    }, deps, { sessionId: 'connect-replace-thumbnail' });
    expect(result.ok).toBe(true);
    expect(getProblem('project-list-save:doc_a')).toBeUndefined();
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('replacement body');
    expect(await root.readText('project.json')).not.toBe(foreign);
    expect(store.getSnapshot().diskError).toBeNull();
    expect(connectFolderOf((backend as FolderBackend).directory)!.ops.saveFailure(new Error('outside'))).toBeNull();
  });

  it('SceneStore._saveIntoDocument overwrites with an unknown base', async () => {
    const viewer = {
      availableModels: [], availablePublishedScenes: [], currentScene: null, currentModelUrl: null, currentModelRoot: null,
      registry: { getGltfNodeNames: () => [], getGltfNodeIndex: () => -1, getPathForNode: () => null, getNode: () => null },
      lastLoadResult: null, modes: { has: () => true, setMode: () => {} }, getPlugin: () => undefined,
      loadScene: async () => {}, loadEmptyScene: async () => {},
    };
    const scenes = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
    Object.assign(scenes as unknown as Record<string, unknown>, {
      _workspace: { documentId: 'doc_a', documentProjectId: 'prj_cell', documentPath: 'models/a.glb', name: 'A', base: { kind: 'empty' } },
      _bodySlots: () => ({ draft: 'draft/doc_a' }), _cancelAutosave: () => {},
      _bakeCurrent: async () => enc('baked body'), _expectedDocumentRevision: () => undefined,
      _finishSave: async () => {}, _syncDocumentExperiments: async () => {},
    });
    server.log.length = 0;
    try {
      const entry = scenes as unknown as { _saveIntoDocument(target: { entryId: string; relPath: string }): Promise<unknown> };
      expect(await entry._saveIntoDocument({ entryId: 'doc_a', relPath: 'models/a.glb' })).toBe('saved');
      expect(server.requests('PUT', '/lpf_cell/files/models/a.glb').map(r => r.expectation)).toEqual(['any']);
      expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('baked body');
    } finally { scenes.dispose(); }
  });

  it('writes to a CONNECT folder without a known revision', async () => {
    server.log.length = 0;
    await writeSceneGlbBody({ sceneId: 'doc_a', name: 'A', glb: enc('new body') });
    expect(server.requests('PUT', '/lpf_cell/files/models/a.glb').map(r => r.expectation)).toEqual(['any']);
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('new body');
  });

  it('a planned new document (null) is create-only', async () => {
    await expect(writeSceneGlbBody({ sceneId: 'doc_a', name: 'A', glb: enc('x'), expectedRevision: null }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);
  });
});
