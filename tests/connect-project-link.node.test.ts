// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import * as folders from '../src/core/project/connect/connect-project-folders';

const row = { id: 'lpf_dev', projectId: 'prj_development_lszgkvg', name: 'Development', folderName: 'development',
  canonicalPathKey: 'hash', hasConnectConfig: false, state: 'ready' as const };
const handle = { name: 'development' } as FileSystemDirectoryHandle;
const resolve = (value: string, load: () => Promise<folders.ConnectFolderListResult>, timeoutMs = 3000) =>
  folders.resolveConnectProjectFolder(value, { load, open: () => handle, timeoutMs });
afterEach(() => vi.useRealTimers());

it.each(['development', row.projectId, row.id])('resolves CONNECT selector %s after a late list arrives', async value => {
  let arrive!: (listed: folders.ConnectFolderListResult) => void;
  const pending = resolve(value, () => new Promise(done => { arrive = done; }));
  arrive({ status: 'available', rows: [row] });
  await expect(pending).resolves.toBe(handle);
});
it('bounds a folder source that never answers', async () => {
  vi.useFakeTimers();
  const pending = resolve('development', () => new Promise(() => {}), 50);
  const assertion = expect(pending).rejects.toMatchObject({ name: 'ProjectLinkError', reason: 'connect-timeout' });
  await vi.advanceTimersByTimeAsync(50);
  await assertion;
});
it('names an unapproved folder permission failure', async () => {
  await expect(resolve('development', async () => ({ status: 'available', rows: [{ ...row, state: 'unapproved' }] })))
    .rejects.toMatchObject({ reason: 'folder-permission' });
});
it('does not guess between two matching project slugs', async () => {
  await expect(resolve('development', async () => ({ status: 'available', rows: [row, { ...row, id: 'lpf_copy' }] })))
    .rejects.toMatchObject({ reason: 'project-ambiguous' });
});
it('keeps an offline CONNECT distinct from an unknown project', async () => {
  await expect(resolve('development', async () => ({ status: 'offline' })))
    .rejects.toMatchObject({ reason: 'connect-timeout' });
});
it('returns no match when the folder list is complete', async () => {
  await expect(resolve('missing', async () => ({ status: 'available', rows: [row] }))).resolves.toBeNull();
});

// ── plan-2677 F5/F8: ?source=connect makes CONNECT the only source ──
const required = (value: string, load: () => Promise<folders.ConnectFolderListResult>) =>
  folders.resolveConnectProjectFolder(value, { load, open: () => handle, timeoutMs: 3000, required: true });
const other = { ...row, id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', folderName: 'cell' };
const gone = { ...row, id: 'lpf_gone', projectId: 'prj_gone', name: 'Gone', folderName: 'gone', state: 'missing' as const };

it('9.4 a CONNECT link to an unlisted project names the ready folders as choices', async () => {
  await expect(required('prj_missing', async () => ({ status: 'available', rows: [row, other, gone] }))).rejects.toMatchObject({
    name: 'ProjectLinkError', reason: 'project-not-found', message: 'Project "prj_missing" is not linked in CONNECT.',
    choicesTitle: 'Projects linked in CONNECT:',
    choices: [{ label: 'Development', href: `?project=${row.projectId}` }, { label: 'Cell', href: '?project=prj_cell' }],
  });
});
it('9.4 a CONNECT folder that is not ready is an error with the ready folders, never null', async () => {
  await expect(required('prj_gone', async () => ({ status: 'available', rows: [row, gone] }))).rejects.toMatchObject({
    reason: 'project-not-found', choices: [{ label: 'Development', href: `?project=${row.projectId}` }],
  });
});
it('9.4 no CONNECT on this page is an error for a CONNECT link, null for a plain link', async () => {
  const none = async () => ({ status: 'unavailable' as const, code: 'NOT_SAME_ORIGIN' as const, message: 'Not a loopback page.' });
  await expect(required(row.projectId, none)).rejects.toMatchObject({ reason: 'project-not-found' });
  await expect(resolve(row.projectId, none)).resolves.toBeNull();
});
it('9.4 the listed rows reach the caller for its own error card', async () => {
  const listed = vi.fn();
  await folders.resolveConnectProjectFolder('missing', { load: async () => ({ status: 'available', rows: [row] }), open: () => handle, listed });
  expect(listed).toHaveBeenCalledWith([row]);
});
