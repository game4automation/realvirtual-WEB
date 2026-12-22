// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — a CONNECT project in the Projects dashboard.
 *
 * The host cannot be mounted in a test (see `projects-dashboard-linked.test.tsx`), so this renders
 * the real `ProjectsList` with the rows the host builds (`projectRowsWithConnect` over the list the
 * real list source loads from the in-memory CONNECT) and opens the project through the real store
 * verb the host calls: no file dialog, no permission request, no IndexedDB handle, no
 * `rv-project/linked` row.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectsList } from '../src/core/hmi/projects/ProjectsList';
import {
  CONNECT_CONFIG_NOT_LOADED,
  connectFolderIdOfRow,
  projectRowsWithConnect,
} from '../src/core/hmi/projects/bundled-project-rows';
import {
  _setConnectFolderClientForTests,
  loadConnectProjectFolders,
} from '../src/core/project/connect/connect-project-folders';
import { ProjectStore } from '../src/core/project/project-store';
import { openConnectRow } from '../src/core/hmi/projects/connect-row-open';
import { listHandleKeys, projectHandleKey } from '../src/core/engine/rv-local-filesystem';
import { readLinkedProjects } from '../src/core/project/rv-project-linked';

let server: InMemoryConnectServer;
let root: FakeDir;
let store: ProjectStore;

beforeEach(() => {
  localStorage.clear();
  root = new FakeDir('UR10e-Workcell');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_ur10e', name: 'UR10e Workcell', documents: [] }));
  root.seedDir('connect').seedText('profile.connect.json', '{}');
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_ur', projectId: 'prj_ur10e', name: 'UR10e Workcell', root });
  _setConnectFolderClientForTests(clientFor(server));
  store = new ProjectStore();
});

afterEach(async () => {
  cleanup();
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

async function renderList(onOpen: (id: string) => void = () => {}) {
  const listed = await loadConnectProjectFolders();
  expect(listed.status).toBe('available');
  const rows = projectRowsWithConnect([], [], listed.status === 'available' ? listed : { status: 'unavailable', rows: [] });
  render(
    <ProjectsList
      rows={rows}
      activeProjectId={null}
      modeLocked={false}
      onOpenProject={onOpen}
      onAdd={() => {}}
      onNew={() => {}}
      onLocate={() => {}}
      onRemove={() => {}}
      onRenameProject={() => {}}
      onDeleteProject={() => {}}
    />,
  );
}

describe('Projects dashboard — CONNECT rows', () => {
  it('shows the row with "via CONNECT" and the F9 note', async () => {
    await renderList();
    expect(screen.getByTestId('project-backend-connect:lpf_ur').textContent).toBe('via CONNECT');
    expect(screen.getByTestId('project-note-connect:lpf_ur').textContent).toBe(CONNECT_CONFIG_NOT_LOADED);
    // No Locate, no lock, no Rename/Delete/Remove menu for a CONNECT row.
    expect(screen.queryByTestId('project-lock-connect:lpf_ur')).toBeNull();
    expect(screen.queryByLabelText('Project actions for UR10e Workcell')).toBeNull();
  });

  it('a click opens through CONNECT: no permission request, no IndexedDB handle, no linked row', async () => {
    let clicked: string | null = null;
    await renderList(id => { clicked = id; });
    fireEvent.click(screen.getByText('UR10e Workcell'));
    expect(clicked).toBe('connect:lpf_ur');

    // The host's own open logic for a CONNECT row (ProjectsDashboardHost → openConnectRow).
    const listed = await loadConnectProjectFolders();
    const row = listed.status === 'available' ? listed.rows.find(r => r.id === connectFolderIdOfRow(clicked!)) : undefined;
    expect(await openConnectRow(row!, { store, sceneStore: null, viewer: null })).toBe('show-project');
    expect(store.getProject()?.id).toBe('prj_ur10e');
    expect(root.requestPermissionCalls).toBe(0);
    expect(root.queryPermissionCalls).toBe(0);
    expect(await listHandleKeys()).not.toContain(projectHandleKey('prj_ur10e'));
    expect(readLinkedProjects().some(l => l.id === 'prj_ur10e')).toBe(false);
  });

  it('leaves an incomplete tree to the named store report', async () => {
    server.treeCap = 1;
    const row = { id: 'lpf_ur', projectId: 'prj_ur10e' };
    expect(await openConnectRow(row, { store, sceneStore: null, viewer: null })).toBe('reported');
  });

  it('still returns a host message when CONNECT no longer lists the link', async () => {
    const row = { id: 'lpf_gone', projectId: 'prj_gone' };
    expect(await openConnectRow(row, { store, sceneStore: null, viewer: null })).toEqual({
      message: expect.stringContaining('CONNECT does not list'),
    });
  });

  it('offline: the row says that CONNECT does not answer', async () => {
    const listed = await loadConnectProjectFolders();
    const rows = projectRowsWithConnect([], [], { status: 'offline', rows: listed.status === 'available' ? listed.rows : [] });
    render(
      <ProjectsList rows={rows} activeProjectId={null} modeLocked={false} onOpenProject={() => {}} onAdd={() => {}}
        onNew={() => {}} onLocate={() => {}} onRemove={() => {}} onRenameProject={() => {}} onDeleteProject={() => {}} />,
    );
    expect(screen.getByText('CONNECT does not answer')).toBeTruthy();
  });
});
