// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { glbWithSceneExtras, seedBlob } from './helpers/glb-scene-extras';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { RVProjectFolderWriter } from '../src/core/project/rv-project-folder-writer';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';
import { _setConnectFolderClientForTests, openConnectFolderHandle } from '../src/core/project/connect/connect-project-folders';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { clearAllScenes, setDraftScope, writeActiveId } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { readManifest, updateManifestCas } from '../src/core/project/rv-project-storage';
import { getProblems } from '../src/core/hmi/problems-store';
import { incidentBlockInfo, incidentRowInfo } from './helpers/manifest-open-incident';

const MTIME = Date.UTC(2026, 10, 20);
const BACKUP = '{ "previous": "backup bytes must survive" }\n';
const stores: ProjectStore[] = [];
const writers: RVProjectFolderWriter[] = [];

function manifest(documents: RvDocumentEntry[]): RvProject {
  return {
    schemaVersion: 2, id: 'prj_2533', name: 'No write fixture', kind: 'internal', documents,
    modifiedAt: '2026-11-20T00:00:00.000Z', future: { retained: true },
    'rv-project/library-project-migration': { at: '2026-11-20', added: false, hadLibraries: false, replaced: [] },
    'rv-project/script-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], caseMismatches: [] },
    'rv-project/connect-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], unmatched: [] },
  };
}

async function fixture(drift: number, server?: InMemoryConnectServer): Promise<FakeDir> {
  const root = new FakeDir('no-write');
  const documents: RvDocumentEntry[] = [];
  for (let i = 0; i < 2; i++) {
    const path = `part${i}.glb`;
    const blob = glbWithSceneExtras({}, 128 + i * 4, MTIME + drift);
    await seedBlob(root, path, blob);
    server?.setLastModified(blob, MTIME + drift);
    documents.push({
      id: `doc_${i}`, path, name: `Part ${i}`, sizeBytes: blob.size, mtimeMs: MTIME,
      sha256: await revisionOfBytes(await blob.arrayBuffer()), extrasScan: 2, futureRow: { kept: true },
    });
  }
  root.seedText('project.json', JSON.stringify(manifest(documents))); // Preserve compact formatting too.
  root.seedText('project.json.bak', BACKUP);
  return root;
}

function newStore(): ProjectStore {
  const store = new ProjectStore();
  stores.push(store);
  return store;
}

beforeEach(async () => {
  localStorage.clear();
  clearAllScenes();
  clearAllSceneOwners();
  setDraftScope(null);
  resetProjectStore();
  await clearAllBlobs();
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.closeProject();
  for (const writer of writers.splice(0)) writer.dispose();
  _setConnectFolderClientForTests(null);
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('plan-2533 A1/A2: opening and reopening writes no bytes', () => {
  it.each([
    ['browser', true], ['browser', false], ['CONNECT', true], ['CONNECT', false],
  ] as const)('cacheless incident, %s, existing backup %s', async (kind, backup) => {
    const server = kind === 'CONNECT' ? new InMemoryConnectServer() : undefined;
    const root = await fixture(0, server);
    const base = JSON.parse((await root.readText('project.json'))!) as RvProject;
    for (const [index, row] of base.documents!.entries()) {
      const blob = glbWithSceneExtras(index ? { DocumentInfo: incidentBlockInfo } : {}, 128, MTIME);
      await seedBlob(root, row.path, blob);
      server?.setLastModified(blob, MTIME);
      delete row.sizeBytes; delete row.mtimeMs; delete row.sha256; delete row.extrasScan;
      row.documentInfo = index ? incidentRowInfo : { v: 1, description: 'Synthetic row without a file block' };
    }
    // A missing library marker alone must not turn the identity delta into a write.
    delete base['rv-project/library-project-migration'];
    root.seedText('project.json', JSON.stringify(base));
    if (!backup) await root.removeEntry('project.json.bak');
    const original = await root.readText('project.json');
    if (server) {
      // Each fixture is a different physical source; only its reopen may share memo entries.
      server.addFolder({ id: 'lpf_cacheless', projectId: base.id, name: 'Fixture', root,
        canonicalPathKey: `cacheless-${crypto.randomUUID()}` });
      _setConnectFolderClientForTests(clientFor(server));
    }
    const mutations = vi.spyOn(root.failures, 'check');
    const reads = vi.spyOn(FolderBackend.prototype, 'readDocument');
    // Adoption also probes library/library.json; count only the GLB hash reads.
    const hashReads = () => reads.mock.calls.filter(([ref]) => typeof ref === 'string' && ref.endsWith('.glb')).length;
    const store = newStore();
    const open = () => server ? store.openConnectFolder('lpf_cacheless')
      : store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true });
    expect(await open()).toBe(true);
    const hashes = hashReads();
    expect(hashes).toBe(2);
    expect(reads.mock.calls.filter(([ref]) => typeof ref === 'string' && ref.endsWith('.glb')).map(([ref]) => ref).sort())
      .toEqual(['part0.glb', 'part1.glb']);
    expect(getProblems().filter(p => p.code === 'document-description-kept')).toEqual([]);
    expect(getProblems().find(p => p.code === 'document-summary-too-long')).toMatchObject({ severity: 'info', detail: expect.stringContaining('209') });
    expect(store.getSnapshot().documents.find(row => row.id === 'doc_1')!.documentInfo).toEqual(incidentRowInfo);
    await store.applyManifestDelta(current => ({ ...current, modifiedAt: 'ignored' }));
    await store.closeProject();
    expect(await open()).toBe(true);
    expect(hashReads()).toBe(hashes);
    expect(await root.readText('project.json')).toBe(original);
    expect(await root.readText('project.json.bak')).toBe(backup ? BACKUP : null);
    expect(mutations.mock.calls.filter(([point]) => point === 'write' || point === 'remove')).toEqual([]);
    if (server) { expect(server.requests('PUT')).toEqual([]); expect(server.requests('DELETE')).toEqual([]); }
  });

  it('an unchanged folder with row-owned kept text reports its action without writing', async () => {
    const root = await fixture(0);
    const project = JSON.parse((await root.readText('project.json'))!) as RvProject;
    project.documents![0]!.documentInfoKept = [{
      description: 'Row-owned text survives unchanged opens', keptAt: '2026-11-20T00:00:00.000Z', reason: 'missing-in-file',
    }];
    root.seedText('project.json', JSON.stringify(project));
    const original = await root.readText('project.json');
    const mutations = vi.spyOn(root.failures, 'check');
    const store = newStore();
    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    const hints = getProblems().filter(p => p.code === 'document-description-kept');
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ severity: 'info', action: { commandId: 'document.infoSet' } });
    expect(store.getSnapshot().documents.find(d => d.id === 'doc_0')!.documentInfoKept).toEqual(project.documents![0]!.documentInfoKept);
    await store.closeProject();
    expect(getProblems().filter(p => p.code === 'document-description-kept')).toEqual([]);
    expect(await root.readText('project.json')).toBe(original);
    expect(await root.readText('project.json.bak')).toBe(BACKUP);
    expect(mutations.mock.calls.filter(([point]) => point === 'write' || point === 'remove')).toEqual([]);
  });

  it.each([0, 10_000])('browser folder, mtime drift %i ms', async drift => {
    const root = await fixture(drift);
    const original = await root.readText('project.json');
    const mutations = vi.spyOn(root.failures, 'check');
    const reads = vi.spyOn(FolderBackend.prototype, 'readDocument');
    const hashReads = () => reads.mock.calls.filter(([ref]) => typeof ref === 'string' && ref.endsWith('.glb')).length;
    const store = newStore();

    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    const firstHashes = hashReads();
    expect(firstHashes).toBe(drift ? 2 : 0);
    await store.closeProject();
    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    expect(hashReads()).toBe(firstHashes);
    await store.closeProject();

    expect(await root.readText('project.json')).toBe(original);
    expect(await root.readText('project.json.bak')).toBe(BACKUP);
    expect(mutations.mock.calls.filter(([point]) => point === 'write' || point === 'remove')).toEqual([]);
  });

  it.each([0, 10_000])('CONNECT folder, mtime drift %i ms', async drift => {
    const server = new InMemoryConnectServer();
    const root = await fixture(drift, server);
    server.addFolder({ id: 'lpf_no_write', projectId: 'prj_2533', name: 'Fixture', root });
    _setConnectFolderClientForTests(clientFor(server));
    const original = await root.readText('project.json');
    const reads = vi.spyOn(FolderBackend.prototype, 'readDocument');
    const hashReads = () => reads.mock.calls.filter(([ref]) => typeof ref === 'string' && ref.endsWith('.glb')).length;
    const store = newStore();

    expect(await store.openConnectFolder('lpf_no_write')).toBe(true);
    const firstHashes = hashReads();
    expect(firstHashes).toBe(drift ? 2 : 0);
    await store.closeProject();
    expect(await store.openConnectFolder('lpf_no_write')).toBe(true);
    expect(hashReads()).toBe(firstHashes);
    await store.closeProject();

    expect(await root.readText('project.json')).toBe(original);
    expect(await root.readText('project.json.bak')).toBe(BACKUP);
    expect(server.requests('PUT')).toEqual([]);
    expect(server.requests('DELETE')).toEqual([]);
  });
});

describe('plan-2533 M5: identical active document', () => {
  it.each(['flush', 'debounce', 'close'] as const)('%s leaves manifest and backup untouched', async mode => {
    const root = await fixture(0);
    const project = JSON.parse((await root.readText('project.json'))!) as RvProject;
    project.activeSceneId = 'doc_0';
    root.seedText('project.json', JSON.stringify(project));
    const original = await root.readText('project.json');
    writeActiveId('doc_0');
    const mutations = vi.spyOn(root.failures, 'check');
    const host = {
      getDirectory: () => asDirHandle(root), getManifest: () => project,
      setManifest: vi.fn(),
    };

    if (mode === 'close') {
      const backend = new FolderBackend(asDirHandle(root), { writable: true, writerHost: host, debounceMs: 5 });
      await backend.activate();
      // The actual backend shutdown awaits its writer's flush.
      const { emitSceneMutation } = await import('../src/core/hmi/scene/rv-scene-mutations');
      emitSceneMutation({ type: 'active', id: 'doc_0' });
      await backend.deactivate();
    } else {
      const writer = new RVProjectFolderWriter(host, 5);
      writers.push(writer);
      writer.handleMutation({ type: 'active', id: 'doc_0' });
      if (mode === 'debounce') await vi.waitFor(() => expect(writer.getStatus().pending).toBe(false));
      else await writer.flush();
      expect(writer.isDirty()).toBe(false);
    }
    expect(host.setManifest).not.toHaveBeenCalled();
    expect(await root.readText('project.json')).toBe(original);
    expect(await root.readText('project.json.bak')).toBe(BACKUP);
    expect(mutations.mock.calls.filter(([point]) => point === 'write')).toEqual([]);
  });
});

describe('plan-2533 CONNECT commit notifications', () => {
  it('a no-op keeps E26 local state when another session has written', async () => {
    const server = new InMemoryConnectServer();
    const root = await fixture(0, server);
    server.addFolder({ id: 'lpf_local', projectId: 'prj_2533', name: 'Fixture', root });
    _setConnectFolderClientForTests(clientFor(server));
    const row = { id: 'lpf_local', folderName: 'Fixture', name: 'Fixture', canonicalPathKey: 'local-state-path' };
    const first = openConnectFolderHandle(row);
    const second = openConnectFolderHandle(row);
    await readManifest(first); await readManifest(second);
    const written = vi.fn();
    connectFolderOf(second)!.ops.onManifestWritten(written);
    await updateManifestCas(first, current => ({ ...current!, name: 'Foreign session' }));
    const backup = await root.readText('project.json.bak');
    server.log.length = 0;
    const result = await updateManifestCas(second, current => ({ ...current!, modifiedAt: 'ignored' }));
    expect(result.project.name).toBe('No write fixture');
    expect(result.revision).toBe(result.previousRevision);
    expect(JSON.parse((await root.readText('project.json'))!).name).toBe('Foreign session');
    expect(await root.readText('project.json.bak')).toBe(backup);
    expect(server.requests('PUT')).toEqual([]);
    expect(written).not.toHaveBeenCalled();
  });

  it('no-op 0, real change 1, failed commit 0; config bodies still announce', async () => {
    const server = new InMemoryConnectServer();
    const root = await fixture(0, server);
    server.addFolder({ id: 'lpf_notify', projectId: 'prj_2533', name: 'Fixture', root });
    _setConnectFolderClientForTests(clientFor(server));
    const dir = openConnectFolderHandle({ id: 'lpf_notify', folderName: 'Fixture', name: 'Fixture', canonicalPathKey: 'notify-path' });
    const ops = connectFolderOf(dir)!.ops;
    const written = vi.fn();
    const register = ops.onManifestWritten.bind(ops);
    vi.spyOn(ops, 'onManifestWritten').mockImplementation(listener => register(p => { written(p); listener(p); }));
    const store = newStore();
    expect(await store.openProjectFolder(dir, { skipPermissionRequest: true })).toBe(true);
    const notify = vi.fn();
    store.setProjectChangeNotifier(notify);
    server.log.length = 0;

    await store.applyManifestDelta(current => ({ ...current, modifiedAt: 'ignored' }));
    expect(notify).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(server.requests('PUT')).toEqual([]);
    await store.applyManifestDelta(current => ({ ...current, name: 'Real change' }));
    expect(notify).toHaveBeenCalledOnce();
    expect(written).toHaveBeenCalledOnce();
    expect(server.requests('PUT', '/lpf_notify/files/project.json')).toHaveLength(1);

    notify.mockClear(); written.mockClear();
    server.injectOnce(403, 'FORBIDDEN', { method: 'PUT', route: 'project.json' });
    await expect(store.applyManifestDelta(current => ({ ...current, name: 'Rejected' }))).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(JSON.parse((await root.readText('project.json'))!).name).toBe('Real change');
    expect(store.getProject()!.name).toBe('Real change');

    await store.getBackend()!.writeDocument('connect/a.connect.json', new TextEncoder().encode('{}'), { expectedRevision: 'create' });
    expect(notify).toHaveBeenCalledOnce();
    expect(written).not.toHaveBeenCalled();
    await store.closeProject();
    expect(await store.openProjectFolder(dir, { skipPermissionRequest: true })).toBe(true);
    expect(store.getProject()!.name).toBe('Real change');
  });
});
