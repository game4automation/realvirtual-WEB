// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — "Delete project" is not available for a CONNECT row
 * (documents-projects 5: it removed the manifest and every file without the trash).
 *
 * Two layers, both checked: the row offers no Delete (nor Rename / Remove — CONNECT owns the link),
 * and the recursive delete the dashboard verb performs is refused by the CONNECT handle itself,
 * leaving manifest and files in place. The host's own guard (`handleDeleteProject` refuses a
 * `connect:` row id) cannot be mounted in a test; it is the third layer.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { ProjectsList } from '../src/core/hmi/projects/ProjectsList';
import { projectRowsWithConnect } from '../src/core/hmi/projects/bundled-project-rows';

afterEach(() => cleanup());

describe('Delete project on a CONNECT row', () => {
  it('the CONNECT row offers no Delete, Rename or Remove; a browser row still does', () => {
    const rows = projectRowsWithConnect([], [{ id: 'prj_b', name: 'Browser', hint: 'local', canManage: true, canUnlink: true }], {
      status: 'available',
      rows: [{ id: 'lpf_1', projectId: 'prj_c', name: 'Via Connect', folderName: 'C', canonicalPathKey: 'k', hasConnectConfig: false, state: 'ready' }],
    });
    render(
      <ProjectsList rows={rows} activeProjectId={null} modeLocked={false} onOpenProject={() => {}} onAdd={() => {}}
        onNew={() => {}} onLocate={() => {}} onRemove={() => {}} onRenameProject={() => {}} onDeleteProject={() => {}} />,
    );
    expect(screen.queryByLabelText('Project actions for Via Connect')).toBeNull();
    expect(screen.getByLabelText('Project actions for Browser')).toBeTruthy();
  });

  it('the dashboard delete (recursive removeEntry of every child) is refused; manifest and files stay', async () => {
    const root = new FakeDir('Cell');
    root.seedText('project.json', '{"schemaVersion":2,"id":"p","name":"P","documents":[]}');
    root.seedDir('models').seedText('a.glb', 'glb');
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_1', projectId: 'p', name: 'Cell', root });
    const dir = connectHandleFor(server, 'lpf_1');
    // What ProjectsDashboardHost's delete verb does with a project folder handle.
    const attempt = async () => {
      for await (const name of dir.keys()) await dir.removeEntry(name, { recursive: true });
    };
    await expect(attempt()).rejects.toMatchObject({ name: 'ConnectRawWriteRefusedError' });
    expect(root.childNames()).toEqual(['models', 'project.json']);
    expect(server.log.filter(e => e.method === 'DELETE')).toEqual([]);
  });
});
