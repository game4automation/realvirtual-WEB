// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DashboardMessages, useDashboardOperations } from '../src/core/hmi/projects/dashboard-operations';
import { DestructiveConfirmDialog, type DestructiveConfirmRequest } from '../src/core/hmi/projects/DestructiveConfirmDialog';
import { requestLibraryRemoval } from '../src/core/hmi/projects/library-removal-policy';
import { _resetWindowStack, pushWindow } from '../src/core/hmi/window-stack';
import { GLOBAL_LIBRARY_PROVIDER_ID } from '../src/core/library/global-library-provider';
import { LIBRARY_PROJECTS_PROVIDER_ID } from '../src/core/library/library-origin';
import type { LibrarySource } from '../src/core/library/library-source-registry';
import { detachConfirmationMessage } from '../src/core/library/project-library-attach';
import { withProjectLibraries } from '../src/core/library/project-libraries';
import { newProject, readProjectFolders, withProjectFolders, type RvProject } from '../src/core/project/rv-project-types';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

afterEach(() => {
  cleanup();
  _resetWindowStack();
});

const url = 'https://example.test/catalog.json';
const deleted = 'Delete folder completed.';
const removed = 'Library removed. Its files are not deleted.';
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function setup(kind: 'local' | 'manifest' | 'direct' = 'local') {
  const project = withProjectFolders(withProjectLibraries(newProject('Plant'), kind === 'manifest' ? [url] : []),
    ['empty', 'keep']);
  const backend = () => new FolderBackend(asDirHandle(new FakeDir('Plant')), { writable: true });
  const original = backend();
  const deleteEmptyFolder = vi.spyOn(original, 'deleteEmptyFolder').mockResolvedValue(undefined);
  const onDeleted = vi.fn(async () => {});
  const onRemoved = vi.fn();
  const detach = vi.fn(async (_ref: { url: string } | { projectId: string }) => {});
  const remove = vi.fn(async () => {});
  const store = {
    getBackend: vi.fn(() => original),
    getProject: vi.fn(() => project),
    applyManifestDelta: vi.fn(async (apply: (current: RvProject) => RvProject): Promise<RvProject | null> =>
      apply(project)),
  };
  const direct = kind === 'direct';
  const source: LibrarySource = {
    id: direct ? 'parts' : url, label: 'Parts', kind: direct ? 'project' : 'url',
    writable: false, loaded: true, listEntries: () => [], getEntry: () => null,
    resolveAsset: async () => ({ url }),
    ...(direct ? { placeable: true, direct: true, state: 'ready' } : { remove }),
  };

  // Render the same operation hook, dialog and snackbars as the full viewer host.
  function Dashboard() {
    const operations = useDashboardOperations(store);
    const [request, confirm] = useState<DestructiveConfirmRequest | null>(null);
    const removeLibrary = () => requestLibraryRemoval({
      providerId: direct ? LIBRARY_PROJECTS_PROVIDER_ID : GLOBAL_LIBRARY_PROVIDER_ID, source,
    }, {
      getProject: store.getProject, getOrigin: () => 'user', confirm, runVerb: operations.runVerb,
      projectWarning: (_, label) => detachConfirmationMessage(label, 2), detach, onRemoved,
    });
    return <>
      <button onClick={() => void operations.deleteEmptyFolder(
        { rootId: project.id, relPath: 'empty' }, undefined, onDeleted)}>Delete folder</button>
      <button onClick={removeLibrary}>Remove Parts</button>
      <DestructiveConfirmDialog request={request} onClose={() => confirm(null)} />
      <DashboardMessages {...operations} />
    </>;
  }
  render(<Dashboard />);
  return { store, backend, project, deleteEmptyFolder, onDeleted, remove, detach, onRemoved };
}

it('deletes once on a double click, skips concurrent removal and leaves Escape to the overlay', async () => {
  const h = setup();
  const close = vi.fn();
  pushWindow({ id: 'projects', kind: 'overlay', close });
  let finish!: () => void;
  h.deleteEmptyFolder.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  click('Delete folder');
  click('Delete folder');
  click('Remove Parts');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(h.remove).not.toHaveBeenCalled();
  expect(h.deleteEmptyFolder).toHaveBeenCalledOnce();
  finish();
  expect(await screen.findAllByText(deleted)).toHaveLength(1);
  expect(h.store.applyManifestDelta).toHaveBeenCalledOnce();
  expect(h.onDeleted).toHaveBeenCalledOnce();
  const written = await h.store.applyManifestDelta.mock.results[0].value;
  expect(readProjectFolders(written)).toEqual(['keep']);
  expect(screen.queryByText(removed)).toBeNull();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
  expect(screen.getByText(deleted)).toBeTruthy();
});

it('rejects a stale row even if a different backend opened the same project id', async () => {
  const h = setup();
  h.store.getBackend.mockReturnValue(h.backend());
  click('Delete folder');
  await screen.findByText(/The project changed/);
  expect(h.deleteEmptyFolder).not.toHaveBeenCalled();
  expect(h.store.applyManifestDelta).not.toHaveBeenCalled();
  expect(screen.queryByText(deleted)).toBeNull();
});

it.each(['project', 'backend'])('rejects a %s switch during deletion before touching the manifest', async what => {
  const h = setup();
  h.deleteEmptyFolder.mockImplementationOnce(async () => {
    if (what === 'project') h.store.getProject.mockReturnValue(newProject('Other'));
    else h.store.getBackend.mockReturnValue(h.backend());
  });
  click('Delete folder');
  await screen.findByText(/The project changed/);
  expect(h.store.applyManifestDelta).not.toHaveBeenCalled();
  expect(h.onDeleted).not.toHaveBeenCalled();
  expect(screen.queryByText(deleted)).toBeNull();
});

it.each(['queued', 'committed'])('rejects a switch while the manifest delta is %s', async phase => {
  const h = setup();
  h.store.applyManifestDelta.mockImplementationOnce(async apply => {
    if (phase === 'queued') return apply(newProject('Other'));
    const next = apply(h.project);
    h.store.getBackend.mockReturnValue(h.backend());
    return next;
  });
  click('Delete folder');
  await screen.findByText(/The project changed/);
  expect(h.onDeleted).not.toHaveBeenCalled();
  expect(screen.queryByText(deleted)).toBeNull();
});

it('treats a null manifest commit as failure', async () => {
  const h = setup();
  h.store.applyManifestDelta.mockResolvedValueOnce(null);
  click('Delete folder');
  await screen.findByText('Could not update the project manifest.');
  expect(h.onDeleted).not.toHaveBeenCalled();
  expect(screen.queryByText(deleted)).toBeNull();
});

it('keeps the backend error visible on Escape and never reports success', async () => {
  const h = setup();
  h.deleteEmptyFolder.mockRejectedValueOnce(new Error('Folder is not empty.'));
  click('Delete folder');
  await screen.findByText('Folder is not empty.');
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.getByText('Folder is not empty.')).toBeTruthy();
  expect(h.store.applyManifestDelta).not.toHaveBeenCalled();
  expect(h.onDeleted).not.toHaveBeenCalled();
  expect(screen.queryByText(deleted)).toBeNull();
});

it('removes a local link immediately and reports success exactly once', async () => {
  const h = setup();
  click('Remove Parts');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findAllByText(removed)).toHaveLength(1);
  expect(h.remove).toHaveBeenCalledOnce();
  expect(h.onRemoved).toHaveBeenCalledOnce();
  expect(h.detach).not.toHaveBeenCalled();
});

it('reports a local removal error without success', async () => {
  const h = setup();
  h.remove.mockRejectedValueOnce(new Error('Removal failed.'));
  click('Remove Parts');
  await screen.findByText('Removal failed.');
  expect(h.onRemoved).not.toHaveBeenCalled();
  expect(screen.queryByText(removed)).toBeNull();
});

it.each(['manifest', 'direct'] as const)('confirms a %s library before detaching it', async kind => {
  const h = setup(kind);
  click('Remove Parts');
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain(kind === 'direct' ? '2 placements use this library' : 'Its files are not deleted.');
  expect(h.detach).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
  click('Remove');
  await waitFor(() => expect(h.onRemoved).toHaveBeenCalledOnce());
  expect(h.detach).toHaveBeenCalledWith(kind === 'direct' ? { projectId: 'parts' } : { url });
  if (kind === 'direct') expect(h.remove).not.toHaveBeenCalled();
  else expect(h.detach.mock.invocationCallOrder[0]).toBeLessThan(h.remove.mock.invocationCallOrder[0]);
});

it('leaves a manifest library attached if the write fails', async () => {
  const h = setup('manifest');
  h.detach.mockRejectedValueOnce(new Error('Manifest write failed.'));
  click('Remove Parts');
  click('Remove');
  await screen.findByText('Manifest write failed.');
  expect(h.remove).not.toHaveBeenCalled();
  expect(h.onRemoved).not.toHaveBeenCalled();
  expect(screen.queryByText(removed)).toBeNull();
});
