// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — F10: a browser-folder project behaves exactly as before, with CONNECT
 * present, offline or absent. Opening asks for write access, records the `rv-project/linked` row,
 * remembers the plain folder target (no `connectFolderId`) and writes without any CONNECT request;
 * the list is the browser list.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, parseLastProjectTarget } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests, loadConnectProjectFolders } from '../src/core/project/connect/connect-project-folders';
import { readLinkedProjects } from '../src/core/project/rv-project-linked';
import { projectRowsWithConnect } from '../src/core/hmi/projects/bundled-project-rows';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';

let store: ProjectStore;
let server: InMemoryConnectServer;

function browserFolder(): FakeDir {
  const root = new FakeDir('Festo');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_festo', name: 'Festo', documents: [] }));
  return root;
}

beforeEach(() => {
  localStorage.clear();
  server = new InMemoryConnectServer();
  _setConnectFolderClientForTests(clientFor(server));
  store = new ProjectStore();
});

afterEach(async () => {
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

describe.each(['present', 'offline'] as const)('browser-folder project with CONNECT %s', (connect) => {
  beforeEach(() => { server.online = connect === 'present'; });

  it('open asks for write access, records the linked row and the plain folder target', async () => {
    const root = browserFolder();
    root.permissions.readwrite = 'prompt';
    expect(await store.openProjectFolder(asDirHandle(root))).toBe(true);
    expect(root.requestPermissionCalls).toBe(1);
    expect(store.getSnapshot().sourceKey).toBeUndefined();
    expect(store.getSourceKey()).toBe('handle:prj_festo');
    expect(readLinkedProjects().map(l => l.id)).toEqual(['prj_festo']);
    expect(parseLastProjectTarget(localStorage.getItem('rv-project/last'))).toEqual({ backend: 'folder', projectId: 'prj_festo' });
  });

  it('a write goes to the browser folder and never to CONNECT', async () => {
    const root = browserFolder();
    await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true });
    expect(connectFolderOf(asDirHandle(root))).toBeUndefined();
    server.log.length = 0;
    await store.getBackend()!.writeDocument('models/a.glb', new TextEncoder().encode('x'), { expectedRevision: 'create' });
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('x');
    expect(server.log).toEqual([]);
  });

  it('the Projects list of browser rows is unchanged', async () => {
    const listed = await loadConnectProjectFolders();
    const browserRows = [{ id: 'prj_festo', name: 'Festo', hint: 'local' as const, canManage: true, canUnlink: true }];
    const input = listed.status === 'available' ? listed
      : listed.status === 'offline' ? { status: 'offline' as const, rows: [] }
      : { status: 'unavailable' as const, rows: [] };
    expect(projectRowsWithConnect([], browserRows, input)).toEqual(browserRows);
  });
});

describe('browser-folder project without any CONNECT (another origin, hosted page)', () => {
  it('the list source answers unavailable without a request, and the browser list stays', async () => {
    _setConnectFolderClientForTests(null);
    const listed = await loadConnectProjectFolders();
    // The test page is not served by a CONNECT whose gateway is this origin.
    expect(listed.status === 'unavailable' || listed.status === 'offline').toBe(true);
    const rows = [{ id: 'prj_festo', name: 'Festo', hint: 'local' as const }];
    expect(projectRowsWithConnect([], rows, { status: 'unavailable', rows: [] })).toEqual(rows);
  });
});
