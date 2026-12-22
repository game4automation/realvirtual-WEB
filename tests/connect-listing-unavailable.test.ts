// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 rework 2, item 3c — the shared file listing of a CONNECT folder that was listed only
 * partly or does not answer is a NAMED state (dashboard and `web_project_tree`), never "a project
 * without files". Every CONNECT listing failure is named; browser folders keep their empty-list fallback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor, connectHandleFor } from './helpers/in-memory-connect-server';
import { listProjectFiles } from '../src/core/project/backends/project-backend';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { declareFolder, loadProjectTree, performTreeEdit } from '../src/plugins/mcp-bridge/rv-mcp-project-tree';
import { dashboardTreeMoveIO, deleteDashboardEmptyFolder } from '../src/core/hmi/projects/dashboard-tree-move-io';
import { ConnectFolderError } from '../src/core/project/connect/connect-folder-errors';
import { readProjectFolders, withProjectFolders } from '../src/core/project/rv-project-types';

let server: InMemoryConnectServer;
let root: FakeDir;

beforeEach(() => {
  localStorage.clear();
  resetProjectStore();
  root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [] }));
  root.seedText('notes.knowledge.md', '# notes');
  root.seedDir('plugins').seedText('a.ts', 'export {}');
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  _setConnectFolderClientForTests(clientFor(server));
});

afterEach(async () => {
  await getProjectStore().closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

const connectBackend = () => new FolderBackend(connectHandleFor(server, 'lpf_cell'), { writable: true });

describe('listProjectFiles on a CONNECT folder (rework 2, 3c)', () => {
  it.each(['FORBIDDEN', 'LICENSE_REQUIRED', 'UNAPPROVED', 'LOCKED', 'BUSY', 'HTTP_ERROR'] as const)('%s remains an unavailable listing with its message', async code => {
    const backend = connectBackend();
    const failure = new ConnectFolderError(code, 403, `Listing failed: ${code}`);
    vi.spyOn(backend, 'listAllFiles').mockRejectedValue(failure);
    const listing = await listProjectFiles(backend);
    expect(listing.unavailable).toEqual({ code, message: failure.message });
  });

  it('an unexpected CONNECT listing failure is unavailable while the same browser error keeps empty lists', async () => {
    const failure = new Error('Listing could not be decoded');
    const connect = connectBackend();
    vi.spyOn(connect, 'listAllFiles').mockRejectedValue(failure);
    expect((await listProjectFiles(connect)).unavailable).toEqual({ code: 'HTTP_ERROR', message: failure.message });
    const browser = new FolderBackend(asDirHandle(root), { writable: true });
    vi.spyOn(browser, 'listAllFiles').mockRejectedValue(failure);
    expect(await listProjectFiles(browser)).toEqual({ configs: [], knowledge: [], scripts: [], plainFiles: [] });
  });

  it.each(['TREE_INCOMPLETE', 'OFFLINE', 'FORBIDDEN'] as const)('%s blocks confirmed dashboard folder deletion before disk or manifest changes', async code => {
    const store = getProjectStore();
    expect(await store.openConnectFolder('lpf_cell')).toBe(true);
    await store.applyManifestDelta(p => withProjectFolders(p, ['empty']));
    const backendRead = vi.spyOn(store, 'getBackend');
    const commit = vi.spyOn(store, 'applyManifestDelta');
    server.log.length = 0;
    const manifest = await root.readText('project.json');
    const unavailable = { code, message: `Cannot list: ${code}` };
    await expect(deleteDashboardEmptyFolder(store, 'empty', unavailable)).rejects.toMatchObject(unavailable);
    expect(backendRead).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(readProjectFolders(store.getProject()!)).toContain('empty');
    expect(await root.readText('project.json')).toBe(manifest);
    expect(server.requests('DELETE')).toEqual([]);
    expect(server.requests('PUT')).toEqual([]);
  });

  it('a complete tree lists as before, without a named state', async () => {
    const listing = await listProjectFiles(connectBackend());
    expect(listing.knowledge).toEqual(['notes.knowledge.md']);
    expect(listing.unavailable).toBeUndefined();
  });

  it('an incomplete tree is TREE_INCOMPLETE, not an empty project', async () => {
    server.treeEnumerationFails = true;
    const listing = await listProjectFiles(connectBackend());
    expect(listing.unavailable?.code).toBe('TREE_INCOMPLETE');
    expect(listing.unavailable?.message).toMatch(/only partly/);
  });

  it('a CONNECT that does not answer is OFFLINE', async () => {
    server.online = false;
    const listing = await listProjectFiles(connectBackend());
    expect(listing.unavailable?.code).toBe('OFFLINE');
  });

  it('a browser folder keeps today\'s behaviour on other failures', async () => {
    const broken = { listAllFiles: async () => { throw new Error('revoked'); } } as never;
    expect(await listProjectFiles(broken)).toEqual({ configs: [], knowledge: [], scripts: [], plainFiles: [] });
    const local = await listProjectFiles(new FolderBackend(asDirHandle(root), { writable: true }));
    expect(local.unavailable).toBeUndefined();
  });

  it('web_project_tree carries the named state', async () => {
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    // An own write drops the cached tree, so the next listing asks CONNECT again.
    await getProjectStore().getBackend()!.writeDocument('x.txt', new TextEncoder().encode('x'), { expectedRevision: 'create' });
    server.treeEnumerationFails = true;
    const loaded = await loadProjectTree(getProjectStore());
    expect('error' in loaded).toBe(false);
    expect((loaded as { filesUnavailable?: { code: string } }).filesUnavailable?.code).toBe('TREE_INCOMPLETE');
  });

  it.each(['TREE_INCOMPLETE', 'OFFLINE'] as const)('%s blocks MCP and dashboard edits before any mutation', async code => {
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    await getProjectStore().getBackend()!.writeDocument('x.txt', new TextEncoder().encode('x'), { expectedRevision: 'create' });
    if (code === 'OFFLINE') server.online = false;
    else server.treeEnumerationFails = true;
    const loaded = await loadProjectTree(getProjectStore());
    if ('error' in loaded) throw new Error(loaded.error);
    expect(loaded.filesUnavailable?.code).toBe(code);
    server.log.length = 0;
    const manifest = await root.readText('project.json');
    expect(await declareFolder(loaded, 'new folder')).toEqual({ error: loaded.filesUnavailable!.message });
    await expect(performTreeEdit(loaded, loaded.root, { ok: true, from: 'a', to: 'b' }))
      .rejects.toMatchObject({ code, message: loaded.filesUnavailable!.message });
    // This is the IO factory used by runTreeEdit, with the dashboard's retained flag.
    expect(() => dashboardTreeMoveIO(getProjectStore(), loaded.filesUnavailable))
      .toThrow(loaded.filesUnavailable!.message);
    expect(server.requests('PUT')).toEqual([]);
    expect(server.requests('DELETE')).toEqual([]);
    expect(await root.readText('project.json')).toBe(manifest);
  });
});
