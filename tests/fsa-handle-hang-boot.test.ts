// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import bootSource from '../src/boot/boot-start-model.ts?raw';

// Fake only persistence: structured clone cannot store a FakeDir's methods.
// The permission checks and all reads below use the real production functions.
const HANDLES = new Map<string, FileSystemDirectoryHandle>();
const reads = vi.fn<(key: string) => void>();
vi.mock('../src/core/engine/rv-local-filesystem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>();
  return {
    ...actual,
    isSupported: () => true,
    getHandle: async (key: string) => { reads(key); return HANDLES.get(key) ?? null; },
    listHandleKeys: async () => [...HANDLES.keys()],
    putHandle: async (dir: FileSystemDirectoryHandle, key: string) => {
      HANDLES.set(key, dir);
      actual.clearHandleTimeout(key);
    },
    getFolderHandle: async (key: string, opts: Parameters<typeof actual.ensureHandlePermission>[1]) => {
      reads(key);
      const dir = HANDLES.get(key);
      return dir ? actual.ensureHandlePermission(actual.trackStoredHandle(dir, key), opts) : null;
    },
  };
});

import {
  HANDLE_CALL_TIMEOUT_MS, HANDLE_TIMEOUT_REASON, clearHandleTimeout,
  handleTimeoutReason, projectHandleKey, trackStoredHandle, requestWriteAccess,
} from '../src/core/engine/rv-local-filesystem';
import { LS_KEY_LAST_PROJECT, ProjectStore } from '../src/core/project/project-store';
import { BundledBackend, DEMO_PROJECT_ID } from '../src/core/project/backends/bundled-backend';
import {
  LS_KEY_LINKED_PROJECTS, isSameLinkedFolder, listLinkedProjects, probeLinkedProjectState,
  recordLinkedProject, relinkProject,
} from '../src/core/project/rv-project-linked';
import { ProjectsList } from '../src/core/hmi/projects/ProjectsList';
import { LibraryProjectLoader } from '../src/core/library/library-project-loader';
import { createLibraryProjectLoaderDeps } from '../src/core/library/library-project-backends';

const ID = 'prj_hung';
const KEY = projectHandleKey(ID);
const manifest = { schemaVersion: 2, id: ID, name: 'Customer project', documents: [] };
const lastTarget = JSON.stringify({ backend: 'folder', projectId: ID });

function folder(): FakeDir {
  const dir = new FakeDir('Customer project');
  dir.seedText('project.json', JSON.stringify(manifest));
  return dir;
}

function options() {
  const deployed = { ...manifest, id: 'prj_deploy', name: 'Deploy' };
  const bundled = new BundledBackend({
    fetchImpl: (async (input: RequestInfo | URL) => String(input).endsWith('project.json')
      ? { ok: true, status: 200, json: async () => deployed }
      : { ok: false, status: 404, json: async () => null }) as typeof fetch,
  });
  return { bundledBackend: bundled, rootBackend: bundled, workspaceDefault: false, migrateScenes: false };
}

const stores: ProjectStore[] = [];
function store(): ProjectStore {
  const value = new ProjectStore();
  value.attachToSceneStore({ setSceneHydrator: () => {} });
  stores.push(value);
  return value;
}

beforeEach(() => {
  HANDLES.clear();
  reads.mockClear();
  clearHandleTimeout(KEY);
  clearHandleTimeout(projectHandleKey(DEMO_PROJECT_ID));
  localStorage.removeItem(LS_KEY_LINKED_PROJECTS);
  localStorage.setItem(LS_KEY_LAST_PROJECT, lastTarget);
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  for (const value of stores.splice(0)) await value.closeProject();
  for (const key of HANDLES.keys()) clearHandleTimeout(key);
  HANDLES.clear();
  localStorage.removeItem(LS_KEY_LAST_PROJECT);
  localStorage.removeItem(LS_KEY_LINKED_PROJECTS);
  vi.restoreAllMocks();
});

describe('stored folder handles that never answer', () => {
  it.each(['granted', 'prompt'] as const)('accepts a permission answer after four seconds: %s', async permission => {
    const dir = folder();
    HANDLES.set(KEY, asDirHandle(dir));
    vi.useFakeTimers();
    vi.spyOn(dir, 'queryPermission').mockImplementation(() =>
      new Promise(resolve => setTimeout(() => resolve(permission), 4000)));
    const pending = probeLinkedProjectState(ID);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toBe(permission === 'granted' ? 'ready' : 'needs-grant');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('requires consecutive timeouts and resets on settled permission answers including errors', async () => {
    const dir = folder();
    HANDLES.set(KEY, asDirHandle(dir));
    vi.useFakeTimers();
    const query = vi.spyOn(dir, 'queryPermission');
    const timeout = async () => {
      query.mockImplementation(() => new Promise(() => {}));
      const pending = probeLinkedProjectState(ID);
      await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
      return pending;
    };
    expect(await timeout()).toBe('needs-grant');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(await timeout()).toBe('missing');
    expect(handleTimeoutReason(KEY)).toBe(HANDLE_TIMEOUT_REASON);
    query.mockRejectedValue(new Error('unavailable'));
    expect(await probeLinkedProjectState(ID)).toBe('needs-grant');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(await timeout()).toBe('needs-grant');
    query.mockResolvedValue('granted');
    expect(await probeLinkedProjectState(ID)).toBe('ready');
    expect(await timeout()).toBe('needs-grant');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(await timeout()).toBe('missing');
    query.mockResolvedValue('granted');
    vi.useRealTimers();
    const viewerStore = store();
    expect(await viewerStore.openRecentProject(ID)).toBe(true);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('finishes boot like a denied grant, keeps the locked row, and can re-link and open', async () => {
    recordLinkedProject({ id: ID, name: manifest.name, folderName: manifest.name });
    const denied = folder();
    denied.permissions.readwrite = 'denied';
    HANDLES.set(KEY, asDirHandle(denied));
    const baseline = store();
    const deniedResult = await baseline.resolveActiveProject(options());
    await baseline.hydrateProjectScenes();

    const hung = folder();
    hung.hung = true;
    HANDLES.set(KEY, asDirHandle(hung));
    const savedRows = localStorage.getItem(LS_KEY_LINKED_PROJECTS);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const viewerStore = store();
    const pending = viewerStore.resolveActiveProject(options());
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    const result = await pending;
    vi.useRealTimers();
    await viewerStore.hydrateProjectScenes();

    expect(result.kind).toBe(deniedResult.kind);
    expect(result.project?.id).toBe(deniedResult.project?.id);
    expect(viewerStore.getSnapshot().restoreFailure).toEqual(baseline.getSnapshot().restoreFailure);
    expect(viewerStore.getProject()?.id).toBe('prj_deploy');
    expect(hung.requestPermissionCalls).toBe(0);
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBe(lastTarget);
    expect(localStorage.getItem(LS_KEY_LINKED_PROJECTS)).toBe(savedRows);
    expect(HANDLES.get(KEY)).toBe(asDirHandle(hung));
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toContain(`${KEY}: queryPermission timed out`);

    const rows = await listLinkedProjects();
    expect(rows.map(row => row.id)).toEqual([ID]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const probing = probeLinkedProjectState(ID);
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    const state = await probing;
    vi.useRealTimers();
    expect(state).toBe('missing');
    expect(handleTimeoutReason(KEY)).toBe(HANDLE_TIMEOUT_REASON);
    const locate = vi.fn();
    render(createElement(ProjectsList, {
      rows: [{ id: ID, name: manifest.name, hint: 'local', state, canUnlink: true }],
      activeProjectId: null, modeLocked: false, onOpenProject: vi.fn(), onAdd: vi.fn(), onNew: vi.fn(),
      onLocate: locate, onRemove: vi.fn(), onRenameProject: vi.fn(), onDeleteProject: vi.fn(),
    }));
    expect(screen.getByTestId(`project-locate-${ID}`)).toBeTruthy();
    expect(screen.getByText(HANDLE_TIMEOUT_REASON)).toBeTruthy();
    expect(screen.getByTestId(`project-row-${ID}`).getAttribute('data-state')).toBe('missing');

    const healthy = folder();
    await relinkProject(ID, asDirHandle(healthy));
    expect(HANDLES.get(KEY)).toBe(asDirHandle(healthy));
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(localStorage.getItem(LS_KEY_LINKED_PROJECTS)).toBe(savedRows);
    expect(await probeLinkedProjectState(ID)).toBe('ready');
    const reopened = store();
    expect((await reopened.resolveActiveProject(options())).project?.id).toBe(ID);
    await reopened.hydrateProjectScenes();
    expect(reopened.getProject()?.id).toBe(ID);
  });

  it('allows a permission prompt to outlast the timeout and then open the project', async () => {
    const dir = folder();
    dir.permissions.readwrite = 'prompt';
    let grant!: (value: 'granted') => void;
    const permission = new Promise<'granted'>(resolve => { grant = resolve; });
    const request = vi.spyOn(dir, 'requestPermission').mockReturnValue(permission);
    HANDLES.set(KEY, asDirHandle(dir));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const viewerStore = store();
    let settled = false;
    const opening = viewerStore.openRecentProject(ID);
    void opening.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS * 2);
    expect(request).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    vi.useRealTimers();
    grant('granted');
    expect(await opening).toBe(true);
    expect(viewerStore.getProject()?.id).toBe(ID);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('also leaves a stored-handle write-access prompt unbounded', async () => {
    const dir = folder();
    dir.permissions.readwrite = 'prompt';
    let grant!: (value: 'granted') => void;
    const request = vi.spyOn(dir, 'requestPermission').mockReturnValue(
      new Promise<'granted'>(resolve => { grant = resolve; }),
    );
    trackStoredHandle(asDirHandle(dir), KEY);
    vi.useFakeTimers();
    let settled = false;
    const pending = requestWriteAccess(asDirHandle(dir));
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS * 2);
    expect(request).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    grant('granted');
    expect(await pending).toBe(true);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('bounds identity checks but retries a later probe after a timeout', async () => {
    const dir = folder();
    dir.hung = true;
    HANDLES.set(KEY, asDirHandle(dir));
    vi.useFakeTimers();
    const same = isSameLinkedFolder(ID, asDirHandle(dir));
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    expect(await same).toBe(false);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    dir.hung = false;
    expect(await isSameLinkedFolder(ID, asDirHandle(dir))).toBe(true);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(await probeLinkedProjectState(ID)).toBe('ready');
  });

  it('lists a hung handle without boot or a permission prompt', async () => {
    const hung = folder();
    hung.hung = true;
    HANDLES.set(KEY, asDirHandle(hung));
    recordLinkedProject({ id: ID, name: manifest.name });
    expect((await listLinkedProjects()).map(row => row.id)).toEqual([ID]);
    vi.useFakeTimers();
    const state = probeLinkedProjectState(ID);
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    expect(await state).toBe('needs-grant');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(hung.requestPermissionCalls).toBe(0);
    expect((await listLinkedProjects()).map(row => row.id)).toEqual([ID]);
    hung.hung = false;
    expect(await probeLinkedProjectState(ID)).toBe('ready');
    expect(hung.queryPermissionCalls).toBe(2);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('bounds the first resume manifest lookup before reading content', async () => {
    const dir = folder();
    const lookup = vi.spyOn(dir, 'getFileHandle').mockReturnValue(new Promise(() => {}));
    HANDLES.set(KEY, asDirHandle(dir));
    const viewerStore = store();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = viewerStore.resolveActiveProject(options());
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    expect((await pending).kind).toBe('bundled');
    vi.useRealTimers();
    await viewerStore.hydrateProjectScenes();
    expect(viewerStore.getProject()?.id).toBe('prj_deploy');
    expect(viewerStore.getSnapshot().restoreFailure?.reason).toBe('permission');
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBe(lastTarget);
    expect(HANDLES.get(KEY)).toBe(asDirHandle(dir));
    lookup.mockRestore();
    expect((await store().resolveActiveProject(options())).project?.id).toBe(ID);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
  });

  it('lets ordinary content reads outlast the timeout without marking a healthy folder', async () => {
    const dir = folder();
    const file = await dir.getFileHandle('project.json');
    const contents = await file.getFile();
    let release!: (value: Blob) => void;
    const reading = vi.spyOn(file, 'getFile').mockReturnValue(
      new Promise<Blob>(resolve => { release = resolve; }),
    );
    HANDLES.set(KEY, asDirHandle(dir));
    const viewerStore = store();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const pending = viewerStore.resolveActiveProject(options());
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS * 2);
    expect(reading).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    vi.useRealTimers();
    release(contents);
    expect((await pending).project?.id).toBe(ID);
    await viewerStore.hydrateProjectScenes();
    expect(viewerStore.getProject()?.id).toBe(ID);
    expect(handleTimeoutReason(KEY)).toBeUndefined();
    expect(HANDLES.get(KEY)).toBe(asDirHandle(dir));
  });

  it('settles a linked library as locked without requesting permission', async () => {
    const hung = folder();
    hung.hung = true;
    HANDLES.set(KEY, asDirHandle(hung));
    const deps = createLibraryProjectLoaderDeps();
    const loader = new LibraryProjectLoader({ ...deps, builtinBaseUrl: () => null });
    vi.useFakeTimers();
    loader.setProject({ ...manifest, id: 'prj_parent', libraries: [{ projectId: ID }] });
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
    await loader.whenSettled();
    expect(loader.getNode(ID)?.state.kind).toBe('locked');
    expect(hung.requestPermissionCalls).toBe(0);
  });

  it('?noresume=1 skips all automatic handle reads and leaves the target intact', async () => {
    const hung = folder();
    hung.hung = true;
    HANDLES.set(KEY, asDirHandle(hung));
    HANDLES.set(projectHandleKey(DEMO_PROJECT_ID), asDirHandle(hung));
    expect(bootSource).toContain("noResume: urlParams.get('noresume') === '1'");
    const result = await store().resolveActiveProject({ ...options(), noResume: true });
    expect(result.kind).toBe('bundled');
    expect(reads).not.toHaveBeenCalled();
    expect(hung.queryPermissionCalls).toBe(0);
    expect(hung.requestPermissionCalls).toBe(0);
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBe(lastTarget);
  });
});
