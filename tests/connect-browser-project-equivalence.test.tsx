// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Fake only handle persistence: structured clone cannot round-trip FakeDir methods.
const HANDLES = vi.hoisted(() => new Map<string, FileSystemDirectoryHandle>());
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
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectsList } from '../src/core/hmi/projects/ProjectsList';
import { RecentDocumentsSection } from '../src/core/hmi/projects/RecentDocumentsSection';
import {
  projectRowsWithConnect, projectStatesWithConnect, readyConnectFolderId,
  type ConnectRowsInput,
} from '../src/core/hmi/projects/bundled-project-rows';
import { openConnectRow } from '../src/core/hmi/projects/connect-row-open';
import { openProjectById } from '../src/core/hmi/projects/open-project-by-id';
import { openRecentEntry, type OpenRecentDeps } from '../src/core/hmi/projects/open-recent-entry';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { ProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests, loadConnectProjectFolders } from '../src/core/project/connect/connect-project-folders';
import { probeLinkedProjectState, recordLinkedProject, unlinkProject } from '../src/core/project/rv-project-linked';
import {
  clearHandleTimeout, handleTimeoutReason, HANDLE_CALL_TIMEOUT_MS, HANDLE_TIMEOUT_REASON,
  projectHandleKey, putHandle,
} from '../src/core/engine/rv-local-filesystem';

let root: FakeDir;
let browser: FakeDir;
let store: ProjectStore;
let connect: ConnectRowsInput;
const pid = 'prj_equivalent';
const recent = {
  projectId: pid, backend: 'folder' as const, documentId: 'doc_last', documentName: 'Last',
  documentPath: 'last.glb', projectName: 'Browser name', openedAt: '2026-11-26T10:00:00.000Z',
};

beforeEach(async () => {
  HANDLES.clear();
  localStorage.clear();
  root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: pid, name: 'Browser name',
    activeSceneId: 'doc_last', documents: [{ id: 'doc_last', name: 'Last', path: 'last.glb', thumbnail: '.thumbnails/last.webp' }] }));
  root.seedText('last.glb', 'glb');
  root.seedDir('.thumbnails').seedText('last.webp', 'thumbnail');
  browser = new FakeDir('Cell');
  await putHandle(asDirHandle(browser), projectHandleKey(pid));
  recordLinkedProject({ id: pid, name: 'Browser name', folderName: 'Cell' });
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_equivalent', projectId: pid, name: 'CONNECT label', root });
  _setConnectFolderClientForTests(clientFor(server));
  const listed = await loadConnectProjectFolders();
  expect(listed.status).toBe('available');
  connect = listed.status === 'available' ? listed : { status: 'unavailable', rows: [] };
  store = new ProjectStore();
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  await store.closeProject();
  await unlinkProject(pid);
  clearHandleTimeout(projectHandleKey(pid));
  _setConnectFolderClientForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function timeoutTwice() {
  browser.hung = true;
  vi.useFakeTimers();
  try {
    const first = probeLinkedProjectState(pid);
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    expect(await first).toBe('needs-grant');
    const second = probeLinkedProjectState(pid);
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    expect(await second).toBe('missing');
  } finally { vi.useRealTimers(); }
  expect(handleTimeoutReason(projectHandleKey(pid))).toBe(HANDLE_TIMEOUT_REASON);
}

function list(input: ConnectRowsInput, state: 'ready' | 'missing' = 'ready') {
  const rows = projectRowsWithConnect([], [{ id: pid, name: 'Browser name', caption: 'Cell', hint: 'local', state }], input);
  const opened = vi.fn();
  render(<ProjectsList rows={rows} activeProjectId={null} modeLocked={false} onOpenProject={opened}
    onAdd={() => {}} onNew={() => {}} onLocate={() => {}} onRemove={() => {}}
    onRenameProject={() => {}} onDeleteProject={() => {}} />);
  return { rows, opened };
}

function chain(): OpenRecentDeps {
  const modes = new ModeManager({ viewer: {} as never, pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
    enablePlugin: () => {}, disablePlugin: () => {}, callPlugin: () => {}, setContext: () => {}, emit: () => {},
  } as unknown as ModeHost);
  modes.register({ id: 'viewer', label: 'Viewer', order: 1 });
  return {
    modes, store,
    currentProject: () => { const p = store.getSnapshot(); return p.project ? { id: p.project.id, backend: p.backendKind, sourceKey: p.sourceKey } : null; },
    readyConnectFolderId: id => readyConnectFolderId(connect, id),
    isLinked: () => true,
    resolveLinkedOpen: vi.fn(async () => ({ kind: 'missing' as const })),
    isDemoProject: () => false, documents: () => store.getSnapshot().documents,
    openDocument: vi.fn(async () => {}), forgetRecent: vi.fn(), notify: vi.fn(),
  };
}

describe('one project through a browser link and CONNECT', () => {
  it.each([false, true])('one ready row opens without a picker or permission prompt (two browser timeouts: %s)', async timedOut => {
    if (timedOut) await timeoutTwice();
    const picker = vi.fn();
    vi.stubGlobal('showDirectoryPicker', picker);
    const { rows, opened } = list(connect, timedOut ? 'missing' : 'ready');
    expect(rows).toHaveLength(1);
    expect(screen.queryByText(HANDLE_TIMEOUT_REASON)).toBeNull();
    expect(screen.queryByTestId('project-lock-connect:lpf_equivalent')).toBeNull();
    fireEvent.click(screen.getByText('Browser name'));
    expect(opened).toHaveBeenCalledWith('connect:lpf_equivalent');
    expect(await openConnectRow(connect.rows[0], { store, sceneStore: null, viewer: null })).toBe('show-project');
    expect(store.getSourceKey()).toBe('connect:lpf_equivalent');
    expect(store.getProject()?.activeSceneId).toBe('doc_last');
    expect(store.getSnapshot().documents.find(d => d.id === 'doc_last')?.thumbnail).toBe('.thumbnails/last.webp');
    expect(picker).not.toHaveBeenCalled();
    expect(browser.requestPermissionCalls + root.requestPermissionCalls).toBe(0);
    expect(HANDLES.get(projectHandleKey(pid))).toBe(asDirHandle(browser));
  });

  it.each([undefined, 'handle:prj_equivalent'])('a browser recent (%s) opens through CONNECT and restores its document', async sourceKey => {
    await timeoutTwice();
    const deps = chain();
    expect(await openRecentEntry({ ...recent, sourceKey }, deps)).toBe('opened');
    expect(store.getSourceKey()).toBe('connect:lpf_equivalent');
    expect(deps.resolveLinkedOpen).not.toHaveBeenCalled();
    expect(deps.openDocument).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.openDocument).mock.calls[0][0]).toBe('doc_last');
    expect(browser.requestPermissionCalls).toBe(0);
  });

  it('a browser target already open through the preferred CONNECT source stays open', async () => {
    await store.openConnectFolder('lpf_equivalent');
    const deps = chain();
    const open = vi.spyOn(store, 'openProjectFolder');
    expect(await openProjectById({ projectId: pid, backend: 'folder', browserFolder: true }, deps)).toBe('already-open');
    expect(open).not.toHaveBeenCalled();
    expect(await openRecentEntry(recent, deps)).toBe('opened');
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['available', 'offline', 'unavailable'] as const)('without a ready CONNECT row (%s), the browser timeout reason and lock remain', async status => {
    await timeoutTwice();
    const input: ConnectRowsInput = { status, rows: status === 'available' ? connect.rows.map(r => ({ ...r, state: 'missing' })) : [] };
    list(input, 'missing');
    expect(screen.getByText(HANDLE_TIMEOUT_REASON)).toBeTruthy();
    const states = projectStatesWithConnect(new Map([[pid, 'missing']]), input);
    render(<RecentDocumentsSection entries={[recent]} rowStates={states} modeLabel={() => undefined} busy={false}
      onOpen={() => {}} onForget={() => {}} onClear={() => {}} />);
    expect(screen.getByTestId('recent-lock-doc_last')).toBeTruthy();
    expect(readyConnectFolderId(input, pid)).toBeNull();
  });

  it('ready CONNECT removes the browser lock from recents without erasing its probe state', async () => {
    await timeoutTwice();
    const browserStates = new Map([[pid, 'missing' as const]]);
    render(<RecentDocumentsSection entries={[recent]} rowStates={projectStatesWithConnect(browserStates, connect)}
      modeLabel={() => undefined} busy={false} onOpen={() => {}} onForget={() => {}} onClear={() => {}} />);
    expect(screen.queryByTestId('recent-lock-doc_last')).toBeNull();
    expect(browserStates.get(pid)).toBe('missing');
    expect(handleTimeoutReason(projectHandleKey(pid))).toBe(HANDLE_TIMEOUT_REASON);
  });

  it('without a ready CONNECT match a browser recent still resolves its browser handle', async () => {
    connect = { status: 'unavailable', rows: [] };
    const deps = chain();
    expect(await openRecentEntry(recent, deps)).toBe('project-missing');
    expect(deps.resolveLinkedOpen).toHaveBeenCalledWith(pid);
    expect(store.getSourceKey()).not.toBe('connect:lpf_equivalent');
    expect(deps.openDocument).not.toHaveBeenCalled();
  });
});
