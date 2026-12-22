// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RvProject } from '../src/core/project/rv-project-types';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { readLinkedProjects, LS_KEY_LINKED_PROJECTS } from '../src/core/project/rv-project-linked';
import { setProjectKind } from '../src/core/hmi/projects/set-project-kind';
import { projectHandleKey, putHandle } from '../src/core/engine/rv-local-filesystem';

let dir: FakeDir;
const handles = new Map<string, FileSystemDirectoryHandle>();
vi.mock('../src/core/engine/rv-local-filesystem', async original => {
  const actual = await original<typeof import('../src/core/engine/rv-local-filesystem')>();
  return {
    ...actual,
    putHandle: async (handle: FileSystemDirectoryHandle, key: string) => { handles.set(key, handle); },
    // Fake handles cannot be structured-cloned into IndexedDB. Replace the exported
    // lookup, retaining the real permission check; mocking getHandle alone cannot
    // replace the module-local call made by the real getFolderHandle.
    getFolderHandle: async (key: string, opts: { mode?: 'read' | 'readwrite'; prompt?: boolean } = {}) => {
      const handle = handles.get(key);
      return handle ? actual.ensureHandlePermission(actual.trackStoredHandle(handle, key), opts) : null;
    },
  };
});

function manifest(): RvProject {
  return { schemaVersion: 2, id: 'p', name: 'Plant', canonicalName: 'plant', kind: 'customer',
    createdAt: '2026-01-01', modifiedAt: '2026-01-01', documents: [{ id: 'd', name: 'Part', path: 'Part.glb' }],
    future: { nested: ['keep', { unknown: true }] } };
}
const disk = async () => JSON.parse((await dir.readText('project.json'))!) as RvProject;
beforeEach(async () => {
  handles.clear();
  dir = new FakeDir('plant');
  dir.seedText('project.json', JSON.stringify(manifest()));
  await putHandle(asDirHandle(dir), projectHandleKey('p'));
  localStorage.removeItem(LS_KEY_LINKED_PROJECTS);
  resetProjectStore();
});
afterEach(() => { vi.restoreAllMocks(); resetProjectStore(); });

describe('set project kind', () => {
  it('refuses changes to and from examples, checking the current manifest', async () => {
    await expect(setProjectKind('p', 'examples', getProjectStore())).rejects.toThrow('examples');
    expect(await disk()).toEqual(manifest());
    dir.seedText('project.json', JSON.stringify({ ...manifest(), kind: 'examples' }));
    await expect(setProjectKind('p', 'demo', getProjectStore())).rejects.toThrow('examples');
    expect((await disk()).kind).toBe('examples');
  });

  it('sets only kind, preserving unknown fields and synchronizing the linked cache', async () => {
    const before = manifest();
    const acceptConfirmedProjectMetadata = vi.fn(async () => {});
    await setProjectKind('p', 'library', { acceptConfirmedProjectMetadata });
    const { kind: _old, ...oldFields } = before;
    const { kind, ...newFields } = await disk();
    expect(kind).toBe('library');
    expect(JSON.stringify(newFields)).toBe(JSON.stringify(oldFields));
    expect(readLinkedProjects()[0]).toMatchObject({ id: 'p', kind: 'library', name: 'Plant' });
    expect(acceptConfirmedProjectMetadata).toHaveBeenCalledWith(await disk(), asDirHandle(dir));
  });

  it('rebases a concurrent manifest change and retains both edits and unknown fields', async () => {
    const current = manifest();
    const competing = { ...current, name: 'Renamed concurrently', future: { nested: ['new value'] }, newSection: { x: 7 } };
    const getFileHandle = dir.getFileHandle.bind(dir);
    let reads = 0;
    vi.spyOn(dir, 'getFileHandle').mockImplementation(async (name, options) => {
      if (name === 'project.json' && !options?.create && ++reads === 2) {
        dir.seedText('project.json', JSON.stringify(competing));
      }
      return getFileHandle(name, options);
    });
    await setProjectKind('p', 'demo', { acceptConfirmedProjectMetadata: async () => {} });
    expect(reads).toBeGreaterThan(2);
    expect(await disk()).toEqual({ ...competing, kind: 'demo' });
    expect(readLinkedProjects()[0]).toMatchObject({ name: competing.name, kind: 'demo' });
  });

  it.each(['prompt', 'denied'] as const)('refuses a %s grant without prompting or touching disk/cache/store', async permission => {
    dir.permissions.readwrite = permission;
    const request = vi.spyOn(dir, 'requestPermission');
    const read = vi.spyOn(dir, 'getFileHandle');
    const acceptConfirmedProjectMetadata = vi.fn(async () => {});
    await expect(setProjectKind('p', 'library', { acceptConfirmedProjectMetadata })).rejects.toThrow('open it once first');
    expect(request).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(readLinkedProjects()).toEqual([]);
    expect(acceptConfirmedProjectMetadata).not.toHaveBeenCalled();
  });

  it('refuses a missing or different manifest without creating a project', async () => {
    dir = new FakeDir('gone');
    await putHandle(asDirHandle(dir), projectHandleKey('p'));
    await expect(setProjectKind('p', 'demo', getProjectStore())).rejects.toThrow('no matching readable project.json');
    expect(dir.has('project.json')).toBe(false);
    dir.seedText('project.json', JSON.stringify({ ...manifest(), id: 'other' }));
    await expect(setProjectKind('p', 'demo', getProjectStore())).rejects.toThrow('no matching readable project.json');
    expect((await disk()).id).toBe('other');
  });

  it('publishes confirmed metadata while the open dirty document, content and undo history stay intact', async () => {
    const store = getProjectStore();
    const project = manifest();
    Object.assign(store, { _project: project, _dir: asDirHandle(dir), _writable: true });
    const root = new Group(); root.name = 'Part';
    root.userData.realvirtual = { Drive: { TargetSpeed: 50 } };
    const registry = new NodeRegistry();
    const path = NodeRegistry.computeNodePath(root); registry.registerNode(path, root);
    const viewer = { registry, currentModelRoot: root, signalStore: null, transportManager: null,
      markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {} } as unknown as RVViewer;
    const document = scratchAssetDocument(viewer, 'Part');
    try {
      document.setField(path, 'Drive', 'TargetSpeed', 200, 50);
      await document.whenIdle();
      store.setDirtyDocumentsProbe(() => document.dirty ? [{ name: document.name, depth: 0 }] : []);
      const ops = JSON.stringify(document.ops);
      const reopen = vi.spyOn(store, 'openProjectFolder');
      const rescan = vi.spyOn(store, 'rescanDocuments');
      const published = vi.fn(); const unsubscribe = store.subscribe(published);
      await setProjectKind('p', 'internal', store);
      unsubscribe();
      expect(store.getSnapshot().project?.kind).toBe('internal');
      expect(store.getProject()?.documents).toBe(project.documents);
      expect(document.dirty).toBe(true);
      expect(store.hasUnsavedWork()).toBe(true);
      expect(JSON.stringify(document.ops)).toBe(ops);
      expect(root.userData.realvirtual.Drive.TargetSpeed).toBe(200);
      expect(reopen).not.toHaveBeenCalled(); expect(rescan).not.toHaveBeenCalled();
      expect(published).toHaveBeenCalledTimes(1);
      await document.undo();
      expect(root.userData.realvirtual.Drive.TargetSpeed).toBe(50);
    } finally { document.dispose(); }
  });

  it('does not publish metadata into another folder carrying the same project id', async () => {
    const store = getProjectStore();
    const open = manifest();
    Object.assign(store, { _project: open, _dir: asDirHandle(new FakeDir('copy')) });
    await setProjectKind('p', 'library', store);
    expect(store.getProject()).toBe(open);
    expect(store.getProject()?.kind).toBe('customer');
  });
});
