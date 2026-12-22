// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 rework 1, M4 — CONNECT never blocks the boot or unrelated work.
 *
 * - The boot resolution (`resolveActiveProject`) asks CONNECT nothing: a CONNECT folder open last
 *   time is noted for the after-boot restore, the boot falls back like a lapsed browser grant.
 * - The after-boot restore settles to "unavailable" when CONNECT is down or hangs; the fallback stays.
 * - Every CONNECT request has a deadline: a hanging list settles to `offline`.
 *
 * The scene-ready order of the boot itself is pinned by `scene-ready-contract.test.ts` and
 * `boot-order.test.ts`, which the rework ran unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Fake persistence only; permission probes, timeouts and manifest reads remain real.
const HANDLES = vi.hoisted(() => new Map<string, FileSystemDirectoryHandle>());
// getSceneStore lives in scene-store-ref (main 37dd7ac54); mocking the singleton module with
// importOriginal deadlocked on its import cycle and missed the real getter.
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({
  getSceneStore: vi.fn(() => null),
  setSceneStore: vi.fn(),
}));
vi.mock('../src/core/engine/rv-local-filesystem', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>();
  return {
    ...actual, isSupported: () => true,
    getHandle: async (key: string) => HANDLES.get(key) ?? null,
    listHandleKeys: async () => [...HANDLES.keys()],
    putHandle: async (dir: FileSystemDirectoryHandle, key: string) => { HANDLES.set(key, dir); actual.clearHandleTimeout(key); },
    deleteStoredHandle: async (key: string) => { HANDLES.delete(key); },
    getFolderHandle: async (key: string, opts: Parameters<typeof actual.ensureHandlePermission>[1]) => {
      const dir = HANDLES.get(key);
      return dir ? actual.ensureHandlePermission(actual.trackStoredHandle(dir, key), opts) : null;
    },
  };
});
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, resetProjectStore, LS_KEY_LAST_PROJECT } from '../src/core/project/project-store';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { CONNECT_DEADLINES, ConnectFolderClient } from '../src/core/project/connect/connect-folder-client';
import {
  _setConnectFolderClientForTests,
  loadConnectProjectFolders,
} from '../src/core/project/connect/connect-project-folders';
import { connectRestoreDocument, restoreConnectProjectAfterBoot } from '../src/core/project/connect/connect-boot-restore';
import { restoreFailureMessage } from '../src/core/hmi/projects/projects-auto-open';
import { hasReportedOpenFailure } from '../src/core/hmi/open-failure-report';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { getInstructions, _resetStoreForTests } from '../src/core/hmi/instruction-store';
import { completeDocumentOpen, currentOpenIntent, documentOpenContext, owns } from '../src/core/engine/rv-document-open';
import { rememberSession } from '../src/core/project/rv-project-resume-store';
import type { RvProject } from '../src/core/project/rv-project-types';
import { openProjectById } from '../src/core/hmi/projects/open-project-by-id';
import { openWorkspaceDefaultBackend } from '../src/core/project/rv-workspace-default';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import * as sceneSingleton from '../src/core/hmi/scene/scene-store-ref';
import { clearHandleTimeout, deleteStoredHandle, HANDLE_CALL_TIMEOUT_MS, projectHandleKey, putHandle } from '../src/core/engine/rv-local-filesystem';

const LIST_MS = CONNECT_DEADLINES.listMs;
let server: InMemoryConnectServer;
let store: ProjectStore;

function bundled(): BundledBackend {
  return new BundledBackend({ fetchImpl: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch });
}

beforeEach(() => {
  clearAllProblems(); _resetStoreForTests();
  HANDLES.clear();
  vi.mocked(sceneSingleton.getSceneStore).mockReturnValue(null);
  localStorage.clear();
  resetProjectStore();
  server = new InMemoryConnectServer();
  const root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [] }));
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  _setConnectFolderClientForTests(clientFor(server));
  CONNECT_DEADLINES.listMs = 80;
  localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_cell', connectFolderId: 'lpf_cell' }));
  store = new ProjectStore();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await deleteStoredHandle(projectHandleKey('prj_cell'));
  clearHandleTimeout(projectHandleKey('prj_cell'));
  CONNECT_DEADLINES.listMs = LIST_MS;
  await store.closeProject();
  clearAllProblems(); _resetStoreForTests();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

describe('a browser boot target also offered by CONNECT', () => {
  it.each(['hanging', 'denied', 'missing'] as const)('%s browser handle: deferred restore opens CONNECT with its active document', async state => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_cell' }));
    const browser = new FakeDir('Cell');
    browser.hung = state === 'hanging';
    browser.permissions.readwrite = 'denied';
    if (state !== 'missing') await putHandle(asDirHandle(browser), projectHandleKey('prj_cell'));
    const root = new FakeDir('Cell');
    root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', activeSceneId: 'doc_last',
      documents: [{ id: 'doc_last', name: 'Last', path: 'last.glb' }] }));
    root.seedText('last.glb', 'glb');
    server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    if (state === 'hanging') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const resolving = singleton.resolveActiveProject({ bundledBackend: bundled(), migrateScenes: false });
    try {
      if (state === 'hanging') await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    } finally {
      // Only the stored-handle deadline is virtual. Finish boot and restore with real timers.
      vi.useRealTimers();
    }
    await resolving;
    expect(server.log).toEqual([]);
    const target = singleton.takePendingConnectRestore();
    expect(target).toEqual({ projectId: 'prj_cell' });
    await singleton.hydrateProjectScenes();
    const openDocument = vi.fn(async () => {});
    vi.mocked(sceneSingleton.getSceneStore).mockReturnValue({
      unloadForProjectSwitch: async () => ({ unloaded: true, previousDoc: null }), openDocument,
    } as unknown as SceneStore);
    expect(await restoreConnectProjectAfterBoot({ modes: null } as never, target!, singleton.projectOpenGeneration)).toBe('opened');
    expect(singleton.getSourceKey()).toBe('connect:lpf_cell');
    expect(openDocument).toHaveBeenCalledWith('doc_last', { openContext: { openId: expect.any(Number), completeOnLoad: true } });
    expect(browser.requestPermissionCalls).toBe(0);
    expect(singleton.getSnapshot().restoreFailure).toBeNull();
    await singleton.closeProject();
  });

  it('a healthy browser handle takes the existing boot path with no CONNECT discovery', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_cell' }));
    const root = new FakeDir('Cell');
    root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [] }));
    await putHandle(asDirHandle(root), projectHandleKey('prj_cell'));
    expect((await store.resolveActiveProject({ bundledBackend: bundled(), migrateScenes: false })).project?.id).toBe('prj_cell');
    expect(store.takePendingConnectRestore()).toBeNull();
    expect(server.log).toEqual([]);
  });

  it.each(['down', 'not-ready', 'other-id'] as const)('CONNECT %s leaves the failed browser restore and fallback intact', async state => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_cell' }));
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    await singleton.resolveActiveProject({ bundledBackend: bundled(), migrateScenes: false });
    await singleton.hydrateProjectScenes();
    const target = singleton.takePendingConnectRestore();
    expect(target).toEqual({ projectId: 'prj_cell' });
    if (state === 'down') server.online = false;
    else server.addFolder({ id: 'lpf_cell', projectId: state === 'other-id' ? 'prj_other' : 'prj_cell',
      name: 'Cell', root: new FakeDir('Cell'), state: state === 'not-ready' ? 'missing' : 'ready' });
    const before = singleton.getProject()?.id;
    const failure = singleton.getSnapshot().restoreFailure;
    expect(await restoreConnectProjectAfterBoot({ modes: null } as never, target!, singleton.projectOpenGeneration)).toBe('unavailable');
    expect(singleton.getProject()?.id).toBe(before);
    expect(singleton.getSnapshot().restoreFailure).toEqual(failure);
    await singleton.closeProject();
  });
});

describe('boot with a CONNECT folder as the last project (M4)', () => {
  it.each(['down', 'hanging'] as const)('CONNECT %s: the boot resolution asks CONNECT nothing and falls back', async (mode) => {
    if (mode === 'down') server.online = false; else server.hang = true;
    const started = performance.now();
    const resolved = await store.resolveActiveProject({ bundledBackend: bundled() });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(server.log).toEqual([]);
    expect(resolved.project?.id).not.toBe('prj_cell');
    // No "permission lapsed" failure is invented for a link that was never asked about.
    expect(store.getSnapshot().restoreFailure).toBeNull();
    expect(store.takePendingConnectRestore()).toBe('lpf_cell');
    expect(store.takePendingConnectRestore()).toBeNull();
  });

  it.each(['down', 'hanging'] as const)('CONNECT %s: the after-boot restore settles to unavailable and switches nothing', async (mode) => {
    await store.resolveActiveProject({ bundledBackend: bundled() });
    if (mode === 'down') server.online = false; else server.hang = true;
    const viewer = { modes: null } as never;
    const { getProjectStore } = await import('../src/core/project/project-store');
    // The restore uses the singleton; give it this test's target.
    const singleton = getProjectStore();
    const before = singleton.getProject()?.id ?? null;
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', singleton.projectOpenGeneration)).toBe('unavailable');
    expect(singleton.getProject()?.id ?? null).toBe(before);
  });

  it('an incomplete tree keeps the fallback and named restore warning, with one Problem and no toast', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    await singleton.resolveActiveProject({ bundledBackend: bundled(), migrateScenes: false });
    await singleton.hydrateProjectScenes();
    const target = singleton.takePendingConnectRestore();
    expect(target).toBe('lpf_cell');
    const before = singleton.getBackend();
    const root = new FakeDir('Cell');
    root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [] }));
    root.seedText('extra.glb', 'glb');
    server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
    server.treeCap = 1;
    const onSwitch = vi.fn();
    expect(await restoreConnectProjectAfterBoot({ modes: null } as never, target!, singleton.projectOpenGeneration,
      { onSwitch })).toBe('unavailable');
    expect(singleton.getBackend()).toBe(before);
    expect(onSwitch).toHaveBeenCalledOnce();
    const context = onSwitch.mock.calls[0][0];
    expect(hasReportedOpenFailure(context)).toBe(true);
    expect(getProblems()).toEqual([expect.objectContaining({
      id: `project-open-failed:${context.openId}`, code: 'project-open-failed',
      detail: expect.stringContaining('listed this project folder only partly'),
    })]);
    expect(getInstructions()).toEqual([]);
    const failure = singleton.getSnapshot().restoreFailure;
    expect(failure).toMatchObject({ projectId: 'prj_cell', projectName: 'Cell' });
    expect(restoreFailureMessage(failure!)).toMatch(/"Cell".*listed this project folder only partly/);
    await singleton.closeProject();
  });

  it('an unavailable restore leaves the fallback document-opened join intact', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const boot = documentOpenContext('fallback');
    const opened = vi.fn();
    let ready!: () => void;
    const scene = new Promise<void>(resolve => { ready = resolve; });
    server.online = false;
    const restore = restoreConnectProjectAfterBoot(
      { modes: null, whenSceneReady: () => scene } as never, 'lpf_cell', getProjectStore().projectOpenGeneration);
    ready();
    await scene;
    // The UI join releases the boot completion while discovery is still pending.
    completeDocumentOpen(boot.openId, currentOpenIntent()!.id, 0, opened);
    expect(await restore).toBe('unavailable');
    expect(opened).toHaveBeenCalledExactlyOnceWith({ openId: boot.openId });
    expect(owns(boot)).toBe(true);
  });

  it('a user document open while the restore waits abandons discovery', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    documentOpenContext('fallback');
    const restore = restoreConnectProjectAfterBoot(
      { modes: null, whenSceneReady: async () => {} } as never, 'lpf_cell', getProjectStore().projectOpenGeneration);
    const user = documentOpenContext('clicked');
    expect(await restore).toBe('abandoned');
    expect(owns(user)).toBe(true);
  });

  it('CONNECT answering: the after-boot restore opens the link and supersedes the fallback', async () => {
    const viewer = { modes: null } as never;
    const { getProjectStore } = await import('../src/core/project/project-store');
    const boot = documentOpenContext('fallback');
    const restore = restoreConnectProjectAfterBoot(viewer, 'lpf_cell', getProjectStore().projectOpenGeneration);
    expect(owns(boot)).toBe(true);
    expect(await restore).toBe('opened');
    expect(owns(boot)).toBe(false);
    expect(getProjectStore().getSourceKey()).toBe('connect:lpf_cell');
    await getProjectStore().closeProject();
  });
});

describe('the deferred restore (rework 2, 3b)', () => {
  const viewer = { modes: null } as never;
  const browserFolder = () => {
    const root = new FakeDir('Local');
    root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_local', name: 'Local', documents: [] }));
    return asDirHandle(root);
  };

  async function fallback() {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    const backend = openWorkspaceDefaultBackend();
    const project = (await backend.readManifest())!;
    Object.assign(singleton as unknown as Record<string, unknown>, {
      _resolved: { backend, project }, _pendingDir: null, _pendingConnectRestore: 'lpf_cell',
    });
    await singleton.hydrateProjectScenes();
    return singleton;
  }

  it.each(['workspace', 'already-open by id'] as const)('selecting the fallback via %s during discovery abandons restore', async route => {
    const singleton = await fallback();
    const generation = singleton.projectOpenGeneration;
    const serve = server.fetchFor();
    let selected = false;
    _setConnectFolderClientForTests(new ConnectFolderClient({
      pageOrigin: server.pageOrigin, sleep: async () => {},
      fetch: (async (input, init) => {
        if (!selected) {
          selected = true;
          if (route === 'workspace') await singleton.openWorkspaceProject();
          else expect(await openProjectById({ projectId: 'workspace-default', backend: 'browser' }, {
            store: singleton, currentProject: () => ({ id: 'workspace-default', backend: 'browser' }),
            isLinked: () => false, resolveLinkedOpen: async () => ({ kind: 'missing' }),
          })).toBe('already-open');
        }
        return serve(input, init);
      }) as typeof fetch,
    }));
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', generation)).toBe('abandoned');
    expect(JSON.parse(localStorage.getItem(LS_KEY_LAST_PROJECT)!)).toEqual({ backend: 'browser', projectId: 'workspace-default' });
    await singleton.closeProject();
  });

  it('a user save in the fallback abandons restore and the next boot resolves that fallback', async () => {
    const singleton = await fallback();
    const generation = singleton.projectOpenGeneration;
    const saveFacade = {
      _refuseWhileReplacing: () => {},
      _doc: { runExclusive: (run: () => unknown) => run() }, _save: async () => 'no-op',
    };
    // Real Save entry, with its document queue and body save kept inert.
    await SceneStore.prototype.save.call(saveFacade as unknown as SceneStore);
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', generation)).toBe('abandoned');
    const nextBoot = new ProjectStore();
    const resolved = await nextBoot.resolveActiveProject({ bundledBackend: bundled(), migrateScenes: false });
    expect(resolved.project?.id).toBe('workspace-default');
    expect(nextBoot.takePendingConnectRestore()).toBeNull();
    await singleton.closeProject();
  });

  it('a bundled open waiting on registry readiness during discovery abandons restore at entry', async () => {
    const singleton = await fallback();
    const generation = singleton.projectOpenGeneration;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    Object.assign(singleton as unknown as Record<string, unknown>, {
      _registry: { get: () => null, ready, isMemberBackend: () => false },
    });
    const serve = server.fetchFor();
    let opening: Promise<unknown> | undefined;
    _setConnectFolderClientForTests(new ConnectFolderClient({
      pageOrigin: server.pageOrigin, sleep: async () => {},
      fetch: (async (input, init) => {
        opening ??= singleton.openBundledProject('unknown').catch(() => false);
        return serve(input, init);
      }) as typeof fetch,
    }));
    try {
      expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', generation)).toBe('abandoned');
    } finally { release(); await opening; await singleton.closeProject(); }
  });

  it('the fallback is a linked browser folder: the captured CONNECT target is still restored', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    // The boot's fallback is a browser folder; whatever the last-project record says afterwards,
    // the restore opens the link id captured at boot.
    expect(await singleton.openProjectFolder(browserFolder(), { skipPermissionRequest: true })).toBe(true);
    expect(singleton.getProject()?.id).toBe('prj_local');
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', singleton.projectOpenGeneration)).toBe('opened');
    expect(singleton.getSourceKey()).toBe('connect:lpf_cell');
    await singleton.closeProject();
  });

  it('while a restore is pending, the boot fallback is not recorded as the last project', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    const dir = browserFolder();
    const { FolderBackend } = await import('../src/core/project/backends/folder-backend');
    const backend = new FolderBackend(dir, { writable: true, id: 'folder:prj_local' });
    const project = (await backend.readManifest())!;
    const before = localStorage.getItem(LS_KEY_LAST_PROJECT);
    // What `resolveActiveProject` leaves behind for a fallback folder with a CONNECT target pending.
    Object.assign(singleton as unknown as Record<string, unknown>, {
      _resolved: { backend, project }, _pendingDir: dir, _pendingConnectRestore: 'lpf_cell',
    });
    expect(await singleton.hydrateProjectScenes()).toBe(true);
    expect(singleton.getProject()?.id).toBe('prj_local');
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBe(before);
    expect(singleton.takePendingConnectRestore()).toBe('lpf_cell');
    await singleton.closeProject();
  });

  it('the user opens another project during discovery: the restore is abandoned and not retried', async () => {
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    const generation = singleton.projectOpenGeneration;
    const serve = server.fetchFor();
    let userOpen: Promise<boolean> | null = null;
    _setConnectFolderClientForTests(new ConnectFolderClient({
      pageOrigin: server.pageOrigin,
      sleep: async () => {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        // The user opens a project while CONNECT is still being asked.
        userOpen ??= singleton.openProjectFolder(browserFolder(), { skipPermissionRequest: true });
        await userOpen;
        return serve(input, init);
      }) as typeof fetch,
    }));
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', generation)).toBe('abandoned');
    expect(singleton.getProject()?.id).toBe('prj_local');
    expect(singleton.getSourceKey()).not.toBe('connect:lpf_cell');
    await singleton.closeProject();
  });
});

// ─── Stability test 2026-12-09, B2 ───────────────────────────────────────
//
// A start without an address after a CONNECT session ended on the empty scene: the restore opened
// only `activeSceneId`, which a CONNECT project usually does not carry. It now resolves the target
// the way the boot does (`resolveResumeTarget`) and shows the dashboard when nothing resolves.

describe('B2 — what the restored CONNECT project opens', () => {
  const viewer = { modes: null } as never;
  const DOCS = [
    { id: 'doc_start', name: 'Start', path: 'start.glb' },
    { id: 'doc_last', name: 'Last', path: 'last.glb' },
  ];

  function serveCell(manifest: Record<string, unknown>): void {
    const root = new FakeDir('Cell');
    root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: DOCS, ...manifest }));
    root.seedText('start.glb', 'glb');
    root.seedText('last.glb', 'glb');
    server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  }

  async function restore(): Promise<{ openDocument: ReturnType<typeof vi.fn>; showDashboard: ReturnType<typeof vi.fn> }> {
    const openDocument = vi.fn(async () => {});
    const showDashboard = vi.fn();
    vi.mocked(sceneSingleton.getSceneStore).mockReturnValue({
      unloadForProjectSwitch: async () => ({ unloaded: true, previousDoc: null }), openDocument,
    } as unknown as SceneStore);
    const { getProjectStore } = await import('../src/core/project/project-store');
    const singleton = getProjectStore();
    expect(await restoreConnectProjectAfterBoot(viewer, 'lpf_cell', singleton.projectOpenGeneration, { showDashboard })).toBe('opened');
    await singleton.closeProject();
    return { openDocument, showDashboard };
  }

  it('start without an address after a CONNECT session opens the last document', async () => {
    serveCell({ settings: { start: { document: 'doc_start' } } });
    rememberSession('prj_cell', 'doc_last', 'hmi');
    const { openDocument, showDashboard } = await restore();
    expect(openDocument).toHaveBeenCalledWith('doc_last', { openContext: { openId: expect.any(Number), completeOnLoad: true } });
    expect(showDashboard).not.toHaveBeenCalled();
  });

  it('without a last document it opens the start document (settings.start.document)', async () => {
    serveCell({ settings: { start: { document: 'doc_start' }, defaultModel: 'last.glb' } });
    const { openDocument } = await restore();
    expect(openDocument).toHaveBeenCalledWith('doc_start', { openContext: { openId: expect.any(Number), completeOnLoad: true } });
  });

  it('a remembered document this manifest does not hold falls through to the start document', async () => {
    serveCell({ settings: { defaultModel: 'start.glb' } });
    rememberSession('prj_cell', 'doc_gone', null);
    const { openDocument } = await restore();
    expect(openDocument).toHaveBeenCalledWith('doc_start', { openContext: { openId: expect.any(Number), completeOnLoad: true } });
  });

  it('without any target it shows the project dashboard, not an empty scene', async () => {
    serveCell({});
    const { openDocument, showDashboard } = await restore();
    expect(openDocument).not.toHaveBeenCalled();
    expect(showDashboard).toHaveBeenCalledTimes(1);
  });

  it('the order is the boot\'s: remembered, then activeSceneId, then the start document', () => {
    const project = { schemaVersion: 2, id: 'p', name: 'P', documents: DOCS, activeSceneId: 'doc_last',
      settings: { start: { document: 'doc_start' } } } as unknown as RvProject;
    expect(connectRestoreDocument(project, { asset: 'start.glb' })?.id).toBe('doc_start');
    expect(connectRestoreDocument(project, null)?.id).toBe('doc_last');
    expect(connectRestoreDocument({ ...project, activeSceneId: undefined } as RvProject, null)?.id).toBe('doc_start');
    expect(connectRestoreDocument({ ...project, activeSceneId: undefined, settings: {} } as RvProject, null)).toBeNull();
  });

  it('a dead start document does not hide a valid defaultModel, nor (kiosk) the active document', () => {
    const project = { schemaVersion: 2, id: 'p', name: 'P', documents: DOCS,
      settings: { start: { document: 'doc_deleted' }, defaultModel: 'start.glb' } } as unknown as RvProject;
    expect(connectRestoreDocument(project, null)?.id).toBe('doc_start');
    const kiosk = { ...project, activeSceneId: 'doc_last', settings: { start: { document: 'doc_deleted' } } } as unknown as RvProject;
    expect(connectRestoreDocument(kiosk, null, { modeLocked: true })?.id).toBe('doc_last');
  });
});

describe('deadlines (M4)', () => {
  it('a hanging list settles to offline within the discovery deadline', async () => {
    server.hang = true;
    const started = performance.now();
    expect(await loadConnectProjectFolders()).toEqual({ status: 'offline' });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('a LOCKED/BUSY retry wait is cut by the discovery deadline (abortable sleep)', async () => {
    for (let i = 0; i < 4; i++) server.injectOnce(503, 'BUSY', { retryAfter: '5' });
    // The production sleep (none injected), so the wait itself must end with the deadline.
    const client = new ConnectFolderClient({ pageOrigin: server.pageOrigin, fetch: server.fetchFor() });
    const started = performance.now();
    await expect(client.list()).rejects.toMatchObject({ code: 'OFFLINE' });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('a hanging tree read fails by name instead of hanging forever', async () => {
    server.hang = true;
    const saved = CONNECT_DEADLINES.metadataMs;
    CONNECT_DEADLINES.metadataMs = 80;
    try {
      await expect(clientFor(server).tree('lpf_cell')).rejects.toMatchObject({ name: 'ConnectFolderError', code: 'OFFLINE' });
    } finally {
      CONNECT_DEADLINES.metadataMs = saved;
    }
  });
});
