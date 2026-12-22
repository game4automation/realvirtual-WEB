// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2677 9.14 — `?source=connect` (F8, D5): the project of a link comes from its CONNECT folder only.
 *
 * The same project id also sits in the bundled demo and behind a browser folder handle; with
 * `source: 'connect'` the CONNECT folder opens, without it the existing order is unchanged. A
 * missing CONNECT folder is the error card with the linked folders as choices, never another source.
 * The CONNECT selection logic is the real one; only its list and its handle shim are injected.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore, LS_KEY_LAST_PROJECT } from '../src/core/project/project-store';
import { BundledBackend, DEMO_PROJECT_ID } from '../src/core/project/backends/bundled-backend';
import { BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { getFolderHandle } from '../src/core/engine/rv-local-filesystem';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import type { ConnectFolderListResult } from '../src/core/project/connect/connect-project-folders';

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  handles: new Map<string, FileSystemDirectoryHandle>(),
  calls: [] as Array<{ value: string; required: boolean }>,
}));

vi.mock('../src/core/project/connect/connect-project-folders', async original => {
  const real = await original<typeof import('../src/core/project/connect/connect-project-folders')>();
  return {
    ...real,
    resolveConnectProjectFolder: (value: string, deps: Parameters<typeof real.resolveConnectProjectFolder>[1] = {}) => {
      h.calls.push({ value, required: deps.required === true });
      return real.resolveConnectProjectFolder(value, {
        ...deps,
        load: async () => ({ status: 'available', rows: h.rows } as unknown as ConnectFolderListResult),
        open: row => h.handles.get(row.id)!,
      });
    },
  };
});
vi.mock('../src/core/engine/rv-local-filesystem', async original => ({
  ...await original<typeof import('../src/core/engine/rv-local-filesystem')>(),
  getFolderHandle: vi.fn(async () => null),
}));

const manifest = (id: string, name: string) => JSON.stringify({ schemaVersion: 2, id, name, documents: [] });

function folder(id: string, name: string, connectId?: string): FileSystemDirectoryHandle {
  const dir = new FakeDir(name);
  dir.seedText('project.json', manifest(id, name));
  if (connectId) {
    Object.defineProperty(dir, Symbol.for('rv.connectFolder'), { value: { folderId: connectId,
      ops: { rememberManifest: vi.fn(), refusalToOpen: vi.fn(async () => null), onManifestWritten: vi.fn() } } });
  }
  return asDirHandle(dir);
}

/** A bundled demo that serves `id` under the name "From the bundle". */
function options(projectId: string, source?: 'connect') {
  const fetchImpl = vi.fn(async () => new Response(manifest(projectId, 'From the bundle'), { status: 200 }));
  const bundledBackend = new BundledBackend({ baseUrl: 'https://bundle.test/', fetchImpl });
  const noFetch = vi.fn(async () => new Response('', { status: 404 }));
  const rootBackend = new BundledBackend({ baseUrl: 'https://root.test/', fetchImpl: noFetch });
  return { projectId, ...(source ? { source } : {}), bundledBackend, rootBackend,
    bundledRegistry: new BundledRegistry({ demo: () => bundledBackend, fetchImpl: noFetch }),
    workspaceDefault: false, migrateScenes: false };
}

/** The same id three times: a CONNECT folder, a browser handle and (for the demo id) the bundle. */
function sameIdEverywhere(id: string): void {
  h.rows = [{ id: 'lpf_same', projectId: id, name: 'From CONNECT', folderName: 'same', canonicalPathKey: 'k', hasConnectConfig: false, state: 'ready' }];
  h.handles.set('lpf_same', folder(id, 'From CONNECT', 'lpf_same'));
  vi.mocked(getFolderHandle).mockImplementation(async key => key === `projectfolder:${id}` ? folder(id, 'From the browser') : null);
}

beforeEach(() => {
  h.rows = []; h.handles.clear(); h.calls = [];
  vi.mocked(getFolderHandle).mockResolvedValue(null);
  localStorage.removeItem(LS_KEY_LAST_PROJECT);
});
afterEach(() => { vi.clearAllMocks(); localStorage.removeItem(LS_KEY_LAST_PROJECT); });

describe('plan-2677 9.14 ?source=connect', () => {
  it.each([DEMO_PROJECT_ID, 'prj_development_lszgkvg'])('opens the CONNECT folder of %s although the bundle and a browser handle carry the same id', async id => {
    sameIdEverywhere(id);
    const resolved = await new ProjectStore().resolveActiveProject(options(id, 'connect'));
    expect(resolved.project?.name).toBe('From CONNECT');
    expect(resolved.backend).toBeInstanceOf(FolderBackend);
    expect(h.calls).toEqual([{ value: id, required: true }]);
    expect(getFolderHandle).not.toHaveBeenCalled();
  });

  it('a missing CONNECT folder is the error card with the linked folders, never another source', async () => {
    sameIdEverywhere(DEMO_PROJECT_ID);
    h.rows.push({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', folderName: 'cell', canonicalPathKey: 'c', hasConnectConfig: false, state: 'ready' });
    h.rows = h.rows.filter(r => r.id !== 'lpf_same');
    await expect(new ProjectStore().resolveActiveProject(options(DEMO_PROJECT_ID, 'connect'))).rejects.toMatchObject({
      name: 'ProjectLinkError', reason: 'project-not-found', message: `Project "${DEMO_PROJECT_ID}" is not linked in CONNECT.`,
      choices: [{ label: 'Cell', href: '?project=prj_cell' }],
    });
    expect(getFolderHandle).not.toHaveBeenCalled();
  });

  it('without source the order is unchanged: bundle for the demo id, browser handle before CONNECT', async () => {
    sameIdEverywhere(DEMO_PROJECT_ID);
    expect((await new ProjectStore().resolveActiveProject(options(DEMO_PROJECT_ID))).project?.name).toBe('From the bundle');
    sameIdEverywhere('prj_development_lszgkvg');
    expect((await new ProjectStore().resolveActiveProject(options('prj_development_lszgkvg'))).project?.name).toBe('From the browser');
    expect(h.calls).toEqual([]);
  });
});
