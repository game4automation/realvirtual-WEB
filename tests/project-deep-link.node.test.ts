// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as projectStores from '../src/core/project/project-store';
import * as documentModes from '../src/core/project/rv-document-mode-store';
import { openDeepLinkDocument } from '../src/boot/boot-document-link';
import { ProjectStore, LS_KEY_LAST_PROJECT } from '../src/core/project/project-store';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { openDocumentLink, projectChoices, resolveDeepLinkDocument } from '../src/core/project/rv-project-link';
import { documentOpenContext, OpenSupersededError, owns } from '../src/core/engine/rv-document-open';
import { getFolderHandle } from '../src/core/engine/rv-local-filesystem';
import { recordLinkedProject, readLinkedProjects } from '../src/core/project/rv-project-linked';
import { installMemoryLocalStorage } from './helpers/memory-local-storage';
import { DocumentNotMemberError } from '../src/core/hmi/scene/document-not-member-error';
import type { ProjectLinkError } from '../src/core/project/rv-project-link-error';
import * as relocation from '../src/core/project/rv-relocated-documents';
import * as browserLookup from '../src/core/project/browser-doc-lookup';
import * as bundledRouting from '../src/core/project/rv-bundled-document-routing';

vi.mock('../src/core/editor/rv-editor-draft-recovery', () => ({ inventoryEditorDrafts: async () => ({ root: null, base: null, name: null }) }));
vi.mock('../src/core/library/library-document-edit', () => ({ recoverableLibraryIds: () => [] }));

it('pins the browser in project link choices without changing first-label wins', () => {
  const browser = { id: 'workspace-default', name: 'Browser project' };
  expect(projectChoices([{ id: 'a', name: 'Alpha' }, browser, { ...browser, name: 'Alias' }])
    .map(choice => choice.label)).toEqual(['Browser project', 'Alpha']);
});

/** Storage transport only; the document-mode store, its keys, parser and resume policy are real. */
function memoryModeDb(): IDBDatabase {
  const records = new Map<IDBValidKey, unknown>();
  return {
    addEventListener() {}, close() {},
    transaction() {
      const tx = { oncomplete: null as null | (() => void), objectStore: () => ({
        getAllKeys: () => request([...records.keys()]),
        get: (key: IDBValidKey) => request(records.get(key)),
        put: (value: unknown, key: IDBValidKey) => { records.set(key, value); return request(key); },
      }) };
      function request<T>(result: T) {
        const req = { result, onsuccess: null as null | (() => void) };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      }
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  } as unknown as IDBDatabase;
}

const source = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('../src/core/project/connect/connect-project-folders', () => ({
  resolveConnectProjectFolder: source.resolve,
}));
vi.mock('../src/core/engine/rv-local-filesystem', async original => ({
  ...await original<typeof import('../src/core/engine/rv-local-filesystem')>(),
  getFolderHandle: vi.fn(async () => null),
}));

const project = {
  schemaVersion: 2, id: 'prj_development_lszgkvg', name: 'Development',
  documents: [{ id: 'doc_dual-crx-rail-dual-crx-rail_bxaiht', name: 'Dual CRX Rail', path: 'dual-crx-rail/dual-crx-rail.glb' }],
};
const noFetch = vi.fn(async () => new Response('', { status: 404 }));
function options(projectId?: string) {
  const bundledBackend = new BundledBackend({ fetchImpl: noFetch });
  return { projectId, bundledBackend, rootBackend: bundledBackend,
    bundledRegistry: new BundledRegistry({ demo: () => bundledBackend, fetchImpl: noFetch }),
    workspaceDefault: false, migrateScenes: false };
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => {
  installMemoryLocalStorage();
  source.resolve.mockResolvedValue(null);
  vi.mocked(getFolderHandle).mockResolvedValue(null);
});

describe('LOP #641 explicit project boot', () => {
  it.each(['development', project.id, 'lpf_development'])('waits for CONNECT before resolving %s and its document', async value => {
    const dir = new FakeDir('development');
    dir.seedText('project.json', JSON.stringify(project));
    Object.defineProperty(dir, Symbol.for('rv.connectFolder'), { value: { folderId: 'lpf_development', ops: { rememberManifest: vi.fn(), refusalToOpen: vi.fn(async () => null), onManifestWritten: vi.fn() } } });
    let arrive!: (handle: FileSystemDirectoryHandle) => void;
    source.resolve.mockImplementation(() => new Promise(resolve => { arrive = resolve; }));
    const store = new ProjectStore();
    let done = false;
    const pending = store.resolveActiveProject(options(value)).then(result => { done = true; return result; });
    // plan-2677: the second argument only collects the listed rows for the error card's choices.
    await vi.waitFor(() => expect(source.resolve).toHaveBeenCalledWith(value, expect.objectContaining({ listed: expect.any(Function) })));
    expect(done).toBe(false);
    arrive(asDirHandle(dir));
    const result = await pending;
    expect(result.project?.id).toBe(project.id);
    expect(result.documents[0]?.id).toBe(project.documents[0].id);
    expect(result.backend.isActive).toBe(false);
    expect(store.takePendingConnectRestore()).toBeNull();
    expect(dir.requestPermissionCalls).toBe(0);
  });

  it('applies the CONNECT open invariants: incomplete tree refused, writer subscribed', async () => {
    const dir = new FakeDir('development');
    dir.seedText('project.json', JSON.stringify(project));
    const ops = { rememberManifest: vi.fn(), refusalToOpen: vi.fn(async () => null as string | null), onManifestWritten: vi.fn() };
    Object.defineProperty(dir, Symbol.for('rv.connectFolder'), { value: { folderId: 'lpf_development', ops } });
    source.resolve.mockResolvedValue(asDirHandle(dir));
    await new ProjectStore().resolveActiveProject(options('lpf_development'));
    expect(ops.refusalToOpen).toHaveBeenCalledWith(true);
    expect(ops.rememberManifest).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), true);
    expect(ops.onManifestWritten).toHaveBeenCalledTimes(1);
    ops.refusalToOpen.mockResolvedValue('This CONNECT project folder is incomplete.');
    await expect(new ProjectStore().resolveActiveProject(options('lpf_development')))
      .rejects.toMatchObject({ name: 'ProjectLinkError', reason: 'project-not-found', message: 'This CONNECT project folder is incomplete.' });
  });

  it('never falls back when an explicit project is unknown', async () => {
    source.resolve.mockResolvedValue(null);
    await expect(new ProjectStore().resolveActiveProject(options('missing')))
      .rejects.toMatchObject({ name: 'ProjectLinkError', reason: 'project-not-found' });
  });

  it('9.4 an unknown project offers the readable projects: ready CONNECT folders and browser-linked ones', async () => {
    recordLinkedProject({ id: 'prj_browser', name: 'Browser One', slug: 'browser-one' });
    source.resolve.mockImplementation(async (_value: string, deps?: { listed?: (rows: unknown[]) => void }) => {
      deps?.listed?.([
        { id: 'lpf_dev', projectId: project.id, name: 'Development', folderName: 'development', state: 'ready' },
        { id: 'lpf_gone', projectId: 'prj_gone', name: 'Gone', folderName: 'gone', state: 'missing' },
      ]);
      return null;
    });
    await expect(new ProjectStore().resolveActiveProject(options('missing'))).rejects.toMatchObject({
      reason: 'project-not-found', choicesTitle: 'Projects you can open:',
      choices: [{ label: 'Development', href: `?project=${project.id}` }, { label: 'Browser One', href: '?project=prj_browser' }],
    });
  });

  it('propagates a CONNECT deadline instead of choosing another project', async () => {
    source.resolve.mockRejectedValue(Object.assign(new Error('CONNECT did not answer within 3000 ms.'), { name: 'ProjectLinkError', reason: 'connect-timeout' }));
    await expect(new ProjectStore().resolveActiveProject(options(project.id)))
      .rejects.toMatchObject({ reason: 'connect-timeout' });
  });

  it('does not discover CONNECT without an explicit project', async () => {
    await new ProjectStore().resolveActiveProject(options());
    expect(source.resolve).not.toHaveBeenCalled();
  });

  it('an explicit empty selector does not restore the last project', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_previous', connectFolderId: 'lpf_previous' }));
    await expect(new ProjectStore().resolveActiveProject(options(''))).rejects.toMatchObject({ reason: 'project-not-found' });
    expect(source.resolve).not.toHaveBeenCalled();
  });

  it('an explicit unknown selector never schedules the previously active CONNECT project', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_previous', connectFolderId: 'lpf_previous' }));
    const store = new ProjectStore();
    await expect(store.resolveActiveProject(options('missing'))).rejects.toMatchObject({ reason: 'project-not-found' });
    expect(store.takePendingConnectRestore()).toBeNull();
  });

  it('without a selector, the previous CONNECT project still uses deferred restore', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: 'prj_previous', connectFolderId: 'lpf_previous' }));
    const store = new ProjectStore();
    await store.resolveActiveProject(options());
    expect(store.takePendingConnectRestore()).toBe('lpf_previous');
    expect(source.resolve).not.toHaveBeenCalled();
  });

  it('resolves a browser-linked slug through the manifest id handle key', async () => {
    const dir = new FakeDir('development');
    dir.seedText('project.json', JSON.stringify(project));
    recordLinkedProject({ id: project.id, name: project.name, slug: 'development' });
    vi.mocked(getFolderHandle).mockResolvedValue(asDirHandle(dir));
    const resolved = await new ProjectStore().resolveActiveProject(options('development'));
    expect(resolved.project?.id).toBe(project.id);
    expect(getFolderHandle).toHaveBeenCalledWith(`projectfolder:${project.id}`, { mode: 'readwrite', prompt: false });
    expect(source.resolve).not.toHaveBeenCalled();
  });

  it('reports missing browser folder permission instead of opening another project', async () => {
    recordLinkedProject({ id: project.id, name: project.name, slug: 'development' });
    await expect(new ProjectStore().resolveActiveProject(options('development'))).rejects.toMatchObject({ reason: 'folder-permission' });
  });

  it.each([project.id, 'development'])('accepts %s when the deploy root itself publishes the requested project', async value => {
    const rootBackend = new BundledBackend({ baseUrl: 'https://root.test/', fetchImpl: async () =>
      new Response(JSON.stringify({ ...project, canonicalName: 'development' })) });
    const resolved = await new ProjectStore().resolveActiveProject({ ...options(value), rootBackend });
    expect(resolved.project?.id).toBe(project.id);
    expect(resolved.backend).toBe(rootBackend);
    expect(source.resolve).not.toHaveBeenCalled();
  });

  it('keeps the CONNECT restore target after hydration without creating a browser-linked row', async () => {
    const dir = new FakeDir('development');
    dir.seedText('project.json', JSON.stringify(project));
    const target = JSON.stringify({ backend: 'folder', projectId: project.id, connectFolderId: 'lpf_development' });
    Object.defineProperty(dir, Symbol.for('rv.connectFolder'), { value: { folderId: 'lpf_development', ops: {
      rememberManifest: vi.fn(), lastProjectTarget: vi.fn(() => target), refusalToOpen: vi.fn(async () => null), onManifestWritten: vi.fn(),
    } } });
    source.resolve.mockResolvedValue(asDirHandle(dir));
    const store = new ProjectStore();
    await store.resolveActiveProject(options(project.id));
    // Isolate the hydration tail's persistence from document reconciliation (covered by boot-order).
    vi.spyOn(store as unknown as { _adoptProject: () => Promise<boolean> }, '_adoptProject').mockResolvedValue(true);
    await store.hydrateProjectScenes();
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBe(target);
    expect(readLinkedProjects()).toEqual([]);
  });
});

describe('LOP #641 document open routing', () => {
  it.each(['relocated', 'browser', 'bundled'] as const)('9.8 passes the actual project after the %s fallback to the mode reader', async route => {
    const destination = { ...project, id: `prj_${route}`, documents: [{ id: 'target', path: 'target.glb', name: 'Target' }] };
    let active = { ...project, id: 'prj_initial' };
    const db = memoryModeDb();
    documentModes.__setDocumentModesDbFactory(async () => db);
    await documentModes.setDocumentMode('browser', active.id, 'target', 'editor');
    await documentModes.setDocumentMode('browser', destination.id, 'target', 'planner');
    const readMode = vi.spyOn(documentModes, 'readDocumentMode');
    const sceneOpen = vi.fn(async (id: string) => {
      if (!active.documents.some(row => row.id === id)) throw new DocumentNotMemberError(id);
    });
    const ctx = { sceneStore: { openDocument: sceneOpen }, viewer: { modes: { has: () => true } },
      libraryProjectLoader: { getNodes: () => [] }, resumeBootMode: null as string | null };
    const singleton = vi.spyOn(projectStores, 'getProjectStore').mockReturnValue({
      getProject: () => active, getBackend: () => ({ kind: 'browser' }),
    } as unknown as ProjectStore);
    const relocated = vi.spyOn(relocation, 'relocatedBundledTarget').mockResolvedValue(
      route === 'relocated' ? { projectId: destination.id, documentId: 'target' } : null);
    const browser = vi.spyOn(browserLookup, 'switchToBrowserDoc').mockImplementation(async () => {
      if (route !== 'browser') return false;
      active = destination;
      return true;
    });
    const bundled = vi.spyOn(bundledRouting, 'openBundledDocumentFallback').mockImplementation(async opts => {
      if (route !== 'bundled') return false;
      active = destination;
      await opts.openDocument('target');
      return true;
    });
    try {
      // Match applyStartModel: the initial lookup and every retry share the boot open.
      const openContext = documentOpenContext('boot routing');
      await openDocumentLink('target', { search: '?doc=target', openContext, store: {
        getProject: () => active, getReadProvider: vi.fn(), getBundledRegistry: vi.fn(),
        openBundledProject: async () => { active = destination; return true; },
      }, openDocument: (id, resolvedProject) => openDeepLinkDocument(ctx as never, id, resolvedProject,
        { ...openContext, failureReport: 'deferred' }) });
      expect(owns(openContext)).toBe(true);
      expect(readMode).toHaveBeenLastCalledWith('browser', destination.id, 'target');
      expect(ctx.resumeBootMode).toBe('planner');
      expect(sceneOpen).toHaveBeenLastCalledWith('target', expect.objectContaining({ modeDecidedByCaller: true }));
    } finally {
      relocated.mockRestore(); browser.mockRestore(); bundled.mockRestore(); singleton.mockRestore(); readMode.mockRestore();
      documentModes.__closeDocumentModesDb();
    }
  });

  it('does not retry the document link when a newer click wins during browser fallback', async () => {
    const openContext = documentOpenContext('boot routing');
    const openDocument = vi.fn().mockRejectedValue(new DocumentNotMemberError('target'));
    const browser = vi.spyOn(browserLookup, 'switchToBrowserDoc').mockImplementation(async () => {
      documentOpenContext('newer click');
      return true;
    });
    try {
      await expect(openDocumentLink('target', { search: '?doc=target', openContext, openDocument,
        store: { getProject: () => project, getReadProvider: () => null, getBundledRegistry: vi.fn(), openBundledProject: vi.fn() },
      })).rejects.toBeInstanceOf(OpenSupersededError);
      expect(browser).toHaveBeenCalledOnce();
      expect(openDocument).toHaveBeenCalledOnce();
    } finally { browser.mockRestore(); }
  });

  it.each([project.documents[0].id, project.documents[0].path, project.documents[0].name])('opens %s only through the selected manifest id', async value => {
    const openDocument = vi.fn(async () => {});
    const getReadProvider = vi.fn();
    const getBundledRegistry = vi.fn();
    const openBundledProject = vi.fn();
    await openDocumentLink(value, { search: '?project=development', openDocument,
      store: { getProject: () => project, getReadProvider, getBundledRegistry, openBundledProject } });
    expect(openDocument).toHaveBeenCalledExactlyOnceWith(project.documents[0].id, project);
    expect(getReadProvider).not.toHaveBeenCalled();
    expect(getBundledRegistry).not.toHaveBeenCalled();
    expect(openBundledProject).not.toHaveBeenCalled();
  });
  it('resolves a legacy scene only by id in the explicit project', async () => {
    const openDocument = vi.fn();
    const store = { getProject: () => project, getReadProvider: vi.fn(), getBundledRegistry: vi.fn(), openBundledProject: vi.fn() };
    const open = (value: string) => openDocumentLink(value, {
      search: `?scene=${encodeURIComponent(value)}&project=${project.id}`, store, openDocument, idOnly: true,
    });
    const row = project.documents[0];
    await expect(open(row.name)).rejects.toMatchObject({ reason: 'document-not-member' });
    await expect(open(row.path)).rejects.toMatchObject({ reason: 'document-not-member' });
    await open(row.id);
    expect(openDocument).toHaveBeenCalledExactlyOnceWith(row.id, project);
    expect(store.getReadProvider).not.toHaveBeenCalled();
    expect(store.openBundledProject).not.toHaveBeenCalled();
  });

  it('never opens or searches another project for an unknown document', async () => {
    const openDocument = vi.fn();
    const getReadProvider = vi.fn();
    await expect(openDocumentLink('doc_foreign', { search: '?project=development', openDocument,
      store: { getProject: () => project, getReadProvider, getBundledRegistry: vi.fn(), openBundledProject: vi.fn() } }))
      .rejects.toMatchObject({ reason: 'document-not-member',
        choices: [{ label: 'Dual CRX Rail', href: `?project=${project.id}&doc=${project.documents[0].id}` }] });
    expect(openDocument).not.toHaveBeenCalled();
    expect(getReadProvider).not.toHaveBeenCalled();
  });
  it('propagates a member open failure without any other project lookup', async () => {
    const failure = new Error('Folder permission is missing.');
    const openDocument = vi.fn(async () => { throw failure; });
    const getReadProvider = vi.fn();
    await expect(openDocumentLink(project.documents[0].path, { search: '?project=development', openDocument,
      store: { getProject: () => project, getReadProvider, getBundledRegistry: vi.fn(), openBundledProject: vi.fn() } })).rejects.toBe(failure);
    expect(openDocument).toHaveBeenCalledOnce();
    expect(getReadProvider).not.toHaveBeenCalled();
  });
});

describe('LOP #641 project-scoped document input', () => {
  const resolve = (value: string, rows = project.documents) =>
    resolveDeepLinkDocument(value, rows);
  it.each([project.documents[0].id, 'dual-crx-rail/dual-crx-rail.glb', './dual-crx-rail\\dual-crx-rail.glb', 'Dual CRX Rail'])('resolves %s to the manifest id', value => {
    expect(resolve(value).id).toBe(project.documents[0].id);
  });
  it('rejects a document outside the selected project', () => {
    expect(() => resolve('doc_foreign')).toThrow(/not.*project/i);
  });
  it('9.1 document-not-member offers the project documents by manifest id, never a path', () => {
    const rows = [...project.documents, { id: 'doc_b', name: 'B', path: 'models/b.glb' }];
    try { resolveDeepLinkDocument('doc_foreign', rows, project.id); }
    catch (error) {
      expect(error).toMatchObject({ name: 'ProjectLinkError', reason: 'document-not-member', choicesTitle: 'Documents in this project:' });
      const choices = (error as ProjectLinkError).choices;
      expect(choices.map(c => c.label)).toEqual(['Dual CRX Rail', 'B']);
      expect(choices.map(c => c.href)).toEqual([
        `?project=${project.id}&doc=${project.documents[0].id}`, `?project=${project.id}&doc=doc_b`]);
      expect(choices.some(c => c.href.includes('.glb'))).toBe(false);
      return;
    }
    throw new Error('Expected a membership error');
  });
  it('keeps the existing case-sensitive path rules', () => {
    expect(() => resolve('DUAL-CRX-RAIL/dual-crx-rail.glb')).toThrow(/not.*project/i);
  });
  it('reports duplicate names as a named ambiguity error', () => {
    try { resolve('Dual CRX Rail', [...project.documents, { id: 'doc_other', name: 'Dual CRX Rail', path: 'other.glb' }]); }
    catch (error) { expect(error).toMatchObject({ name: 'ProjectLinkError', reason: 'document-ambiguous' }); return; }
    throw new Error('Expected an ambiguity error');
  });
  it('prefers an exact id, then path, then a unique name', () => {
    expect(resolve(project.documents[0].id, [...project.documents, { id: 'other', name: project.documents[0].id, path: 'other.glb' }]).id).toBe(project.documents[0].id);
    expect(resolve(project.documents[0].path, [...project.documents, { id: 'other', name: project.documents[0].path, path: 'other.glb' }]).id).toBe(project.documents[0].id);
  });
});
