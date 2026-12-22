// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2677 9.13 — characterisation: one project id in three sources (bundled demo, browser folder
 * handle, CONNECT folder). Which one does `?project=<id>` open, and which one `?project=<id>&source=connect`?
 *
 * Pins today's order (bundled demo id → bundle; browser handle → before CONNECT; CONNECT last) and the
 * `source=connect` answer (always the CONNECT folder). The page port does not enter the resolution: a
 * page on CONNECT's 5100 and a worktree Vite on another loopback port reach the same CONNECT routes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore, LS_KEY_LAST_PROJECT } from '../src/core/project/project-store';
import { BundledBackend, DEMO_PROJECT_ID } from '../src/core/project/backends/bundled-backend';
import { BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { getFolderHandle } from '../src/core/engine/rv-local-filesystem';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { connectFolderEndpoint, type ConnectFolderListResult } from '../src/core/project/connect/connect-project-folders';

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, handles: new Map<string, FileSystemDirectoryHandle>() }));
vi.mock('../src/core/project/connect/connect-project-folders', async original => {
  const real = await original<typeof import('../src/core/project/connect/connect-project-folders')>();
  return { ...real, resolveConnectProjectFolder: (value: string, deps: Parameters<typeof real.resolveConnectProjectFolder>[1] = {}) =>
    real.resolveConnectProjectFolder(value, { ...deps,
      load: async () => ({ status: 'available', rows: h.rows } as unknown as ConnectFolderListResult), open: row => h.handles.get(row.id)! }) };
});
vi.mock('../src/core/engine/rv-local-filesystem', async original => ({
  ...await original<typeof import('../src/core/engine/rv-local-filesystem')>(),
  getFolderHandle: vi.fn(async () => null),
}));

const manifest = (id: string, name: string) => JSON.stringify({ schemaVersion: 2, id, name, documents: [] });
function folder(id: string, name: string): FileSystemDirectoryHandle {
  const dir = new FakeDir(name);
  dir.seedText('project.json', manifest(id, name));
  return asDirHandle(dir);
}

type Source = 'bundle' | 'browser' | 'connect';
/** Put `id` into the named sources; the project NAME says which one answered. */
function seed(id: string, sources: readonly Source[]) {
  h.rows = []; h.handles.clear();
  if (sources.includes('connect')) {
    h.rows.push({ id: 'lpf_x', projectId: id, name: 'connect', folderName: 'x', canonicalPathKey: 'k', hasConnectConfig: false, state: 'ready' });
    h.handles.set('lpf_x', folder(id, 'connect'));
  }
  vi.mocked(getFolderHandle).mockImplementation(async key =>
    sources.includes('browser') && key === `projectfolder:${id}` ? folder(id, 'browser') : null);
  const answer = sources.includes('bundle') ? manifest(id, 'bundle') : null;
  const bundledBackend = new BundledBackend({ baseUrl: 'https://bundle.test/',
    fetchImpl: async () => answer ? new Response(answer, { status: 200 }) : new Response('', { status: 404 }) });
  const noFetch = async () => new Response('', { status: 404 });
  return { projectId: id, bundledBackend, rootBackend: new BundledBackend({ baseUrl: 'https://root.test/', fetchImpl: noFetch }),
    bundledRegistry: new BundledRegistry({ demo: () => bundledBackend, fetchImpl: noFetch }), workspaceDefault: false, migrateScenes: false };
}
async function winner(id: string, sources: readonly Source[], source?: 'connect'): Promise<string | undefined> {
  return (await new ProjectStore().resolveActiveProject({ ...seed(id, sources), ...(source ? { source } : {}) })).project?.name;
}

beforeEach(() => localStorage.removeItem(LS_KEY_LAST_PROJECT));
afterEach(() => { vi.clearAllMocks(); localStorage.removeItem(LS_KEY_LAST_PROJECT); });

describe('plan-2677 9.13 which source wins for one project id', () => {
  const all: Source[] = ['bundle', 'browser', 'connect'];
  it.each([
    // id,                          sources present,           winner without source, with source=connect
    [DEMO_PROJECT_ID, all, 'bundle', 'connect'],
    ['prj_development_lszgkvg', ['browser', 'connect'], 'browser', 'connect'],
    ['prj_development_lszgkvg', ['connect'], 'connect', 'connect'],
  ] as const)('%s in %j: %s, with source=connect %s', async (id, sources, plain, viaConnect) => {
    expect(await winner(id, sources)).toBe(plain);
    expect(await winner(id, sources, 'connect')).toBe(viaConnect);
  });

  it('the page port does not change the source: 5100 and a worktree port reach the same CONNECT', () => {
    const gateway = 'http://127.0.0.1:5100';
    const onConnect = connectFolderEndpoint({ origin: gateway, hostname: '127.0.0.1', protocol: 'http:' }, gateway);
    const onWorktree = connectFolderEndpoint({ origin: 'http://127.0.0.1:8676', hostname: '127.0.0.1', protocol: 'http:' }, gateway);
    expect(onConnect).toMatchObject({ ok: true, baseUrl: gateway });
    expect(onWorktree).toMatchObject({ ok: true, baseUrl: gateway, pageOrigin: 'http://127.0.0.1:8676' });
  });
});
