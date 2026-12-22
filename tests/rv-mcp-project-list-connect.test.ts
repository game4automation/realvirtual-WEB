// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5, F5) — `web_project_list` / `web_project_open` with CONNECT rows.
 *
 * `slug` stays the field web_project_open takes; a CONNECT row adds source, connectFolderId and
 * state; a READY CONNECT link hides the browser link of the same project (E8); opening a CONNECT row
 * goes through CONNECT — no folder handle, no permission prompt and no "grant has lapsed" branch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LinkedProjectEntry } from '../src/core/project/rv-project-linked';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';

let LINKED: LinkedProjectEntry[] = [];
let CACHED: LinkedProjectEntry[] | null = null;
let OPEN: { id: string; name: string } | null = null;
let SOURCE: string | null = null;
const connectOpens: string[] = [];
const folderHandleAsks = vi.fn();

vi.mock('../src/core/project/rv-project-linked', () => ({
  listLinkedProjects: async () => LINKED,
  readLinkedProjects: () => CACHED ?? LINKED,
}));

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({
    getProject: () => OPEN,
    getBackend: () => ({ kind: 'folder', writable: true }),
    getSourceKey: () => SOURCE,
    getSnapshot: () => ({ warnings: [] }),
    hasUnsavedWork: () => false,
    hasUnpersistedWork: () => false,
    rescanDocuments: async () => {},
    openProjectFolder: async () => true,
    openConnectFolder: async (id: string) => {
      connectOpens.push(id);
      OPEN = { id: 'prj_ur10e', name: 'UR10e Workcell' };
      SOURCE = `connect:${id}`;
      return true;
    },
  }),
}));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({
    unloadForProjectSwitch: async () => ({ unloaded: false, previousDoc: null }),
    cancelPendingAutosave: () => true,
  }),
}));

vi.mock('../src/core/engine/rv-local-filesystem', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>(),
  getFolderHandle: async (key: string) => { folderHandleAsks(key); return null; },
}));

let server: InMemoryConnectServer;

beforeEach(() => {
  LINKED = [];
  CACHED = null;
  OPEN = null;
  SOURCE = null;
  connectOpens.length = 0;
  folderHandleAsks.mockClear();
  server = new InMemoryConnectServer();
  const root = new FakeDir('UR10e-Workcell');
  root.seedDir('connect');
  server.addFolder({ id: 'lpf_ur', projectId: 'prj_ur10e', name: 'UR10e Workcell', root });
  server.addFolder({ id: 'lpf_old', projectId: 'prj_old', name: 'Old Cell', root: new FakeDir('Old'), state: 'unapproved' });
  _setConnectFolderClientForTests(clientFor(server));
});

afterEach(() => { _setConnectFolderClientForTests(null); });

async function tools() {
  const { McpProjectTools } = await import('../src/plugins/mcp-bridge/rv-mcp-project-tools');
  return new McpProjectTools(() => undefined);
}

describe('web_project_list with CONNECT rows', () => {
  it('keeps the cached kind through READY → offline → READY and filters CONNECT rows', async () => {
    LINKED = [{ id: 'prj_ur10e', name: 'UR', slug: 'ur', folderName: 'UR', linkedAt: '', kind: 'library' }];
    const t = await tools();
    for (const online of [true, false, true]) {
      server.online = online;
      const result = JSON.parse(await t.webProjectList('library'));
      expect(result.projects).toHaveLength(1);
      expect(result.projects[0]).toMatchObject({ id: 'prj_ur10e', kind: 'library' });
      expect(result.projects[0].source).toBe(online ? 'connect' : undefined);
    }
    expect(folderHandleAsks).not.toHaveBeenCalled();
  });

  it('prefers the CONNECT listing kind and respects its explicit null', async () => {
    LINKED = [{ id: 'prj_ur10e', name: 'UR', slug: 'ur', folderName: 'UR', linkedAt: '', kind: 'customer' }];
    const folder = server.folders.get('lpf_ur')!;
    folder.kind = 'library';
    const t = await tools();
    expect(JSON.parse(await t.webProjectList('library')).projects[0]?.kind).toBe('library');
    folder.kind = null;
    expect(JSON.parse(await t.webProjectList('customer')).projects).toEqual([]);
    expect(JSON.parse(await t.webProjectList('none')).projects.find((p: { id: string }) => p.id === 'prj_ur10e').kind).toBeNull();
  });

  it('uses cached browser metadata even if its handle is no longer stored', async () => {
    CACHED = [{ id: 'prj_ur10e', name: 'UR', slug: 'ur', folderName: 'UR', linkedAt: '', kind: 'demo' }];
    const result = JSON.parse(await (await tools()).webProjectList('demo'));
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({ id: 'prj_ur10e', kind: 'demo', source: 'connect' });
  });

  it('lists CONNECT rows with slug, source, link id and state; the slug field stays', async () => {
    LINKED = [{ id: 'prj_festo', name: 'Festo', slug: 'festo', folderName: 'Festo', linkedAt: '2026-01-01T00:00:00Z' }];
    const json = JSON.parse(await (await tools()).webProjectList());
    expect(json.projects).toEqual([
      { slug: 'ur10e-workcell', name: 'UR10e Workcell', folderName: 'UR10e-Workcell', id: 'prj_ur10e', source: 'connect',
        connectFolderId: 'lpf_ur', state: 'ready', connectConfigNotLoaded: true, kind: null, current: false },
      { slug: 'old-cell', name: 'Old Cell', folderName: 'Old', id: 'prj_old', source: 'connect',
        connectFolderId: 'lpf_old', state: 'unapproved', connectConfigNotLoaded: false, kind: null, current: false },
      { slug: 'festo', name: 'Festo', folderName: 'Festo', id: 'prj_festo', kind: null, current: false },
    ]);
  });

  it('a browser link of a ready CONNECT project is listed once (as CONNECT)', async () => {
    LINKED = [{ id: 'prj_ur10e', name: 'UR10e (browser)', slug: 'ur10e-b', folderName: 'x', linkedAt: '2026-01-01T00:00:00Z' }];
    const json = JSON.parse(await (await tools()).webProjectList());
    expect(json.projects.filter((p: { id: string }) => p.id === 'prj_ur10e')).toHaveLength(1);
    expect(json.projects.find((p: { id: string }) => p.id === 'prj_ur10e').source).toBe('connect');
  });

  it('current compares id AND source', async () => {
    OPEN = { id: 'prj_ur10e', name: 'UR10e Workcell' };
    SOURCE = 'connect:lpf_ur';
    const json = JSON.parse(await (await tools()).webProjectList());
    expect(json.projects.find((p: { id: string }) => p.id === 'prj_ur10e').current).toBe(true);
  });

  it('without a CONNECT (unreachable) the list is the browser list', async () => {
    server.online = false;
    LINKED = [{ id: 'prj_festo', name: 'Festo', slug: 'festo', folderName: 'Festo', linkedAt: '2026-01-01T00:00:00Z' }];
    const json = JSON.parse(await (await tools()).webProjectList());
    expect(json.projects.map((p: { slug: string }) => p.slug)).toEqual(['festo']);
  });
});

describe('web_project_open with CONNECT rows', () => {
  it('opens by slug through CONNECT, without a folder handle or a prompt', async () => {
    const json = JSON.parse(await (await tools()).webProjectOpen('ur10e-workcell', false));
    expect(json).toMatchObject({ opened: true, source: 'connect', connectConfigNotLoaded: true });
    expect(connectOpens).toEqual(['lpf_ur']);
    expect(folderHandleAsks).not.toHaveBeenCalled();
  });

  it('also accepts the link id', async () => {
    await (await tools()).webProjectOpen('lpf_ur', false);
    expect(connectOpens).toEqual(['lpf_ur']);
  });

  it('a CONNECT row that is not ready answers its reason, never "grant has lapsed"', async () => {
    const json = JSON.parse(await (await tools()).webProjectOpen('old-cell', false));
    expect(json.opened).toBe(false);
    expect(json.state).toBe('unapproved');
    expect(json.error).toMatch(/approved root/);
    expect(JSON.stringify(json)).not.toMatch(/lapsed/);
    expect(connectOpens).toEqual([]);
  });

  it('the open CONNECT project is "already open" and re-scanned', async () => {
    OPEN = { id: 'prj_ur10e', name: 'UR10e Workcell' };
    SOURCE = 'connect:lpf_ur';
    const json = JSON.parse(await (await tools()).webProjectOpen('ur10e-workcell', false));
    expect(json).toMatchObject({ opened: true, unchanged: true, source: 'connect' });
    expect(connectOpens).toEqual([]);
  });
});

describe('a hanging CONNECT does not hold up the project tools (M4)', () => {
  it('web_project_list answers with the browser rows within the discovery deadline', async () => {
    const { CONNECT_DEADLINES } = await import('../src/core/project/connect/connect-folder-client');
    const saved = CONNECT_DEADLINES.listMs;
    CONNECT_DEADLINES.listMs = 80;
    server.hang = true;
    LINKED = [{ id: 'prj_festo', name: 'Festo', slug: 'festo', folderName: 'Festo', linkedAt: '2026-01-01T00:00:00Z' }];
    try {
      const started = performance.now();
      const json = JSON.parse(await (await tools()).webProjectList());
      expect(performance.now() - started).toBeLessThan(2000);
      expect(json.projects.map((p: { slug: string }) => p.slug)).toEqual(['festo']);
      // A browser-folder open is not held up either (it proceeds to the folder handle).
      const opened = JSON.parse(await (await tools()).webProjectOpen('festo', false));
      expect(opened.error ?? '').toMatch(/grant/);
      expect(performance.now() - started).toBeLessThan(4000);
    } finally {
      CONNECT_DEADLINES.listMs = saved;
    }
  });
});
