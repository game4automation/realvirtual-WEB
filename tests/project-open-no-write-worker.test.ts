// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real OPFS handles and the production index worker; no checked-in project is opened. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { projectIndexStatus } from '../src/core/project/rv-project-index-status';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { glbWithSceneExtras } from './helpers/glb-scene-extras';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { hashMemoSource, memoizedHash, rememberHash } from '../src/core/project/rv-project-hash-memo';
import { incidentBlockInfo, incidentRowInfo } from './helpers/manifest-open-incident';
import { getProblems } from '../src/core/hmi/problems-store';
import { EXTRAS_SCAN_GENERATION } from '../src/core/project/rv-project-documents';

const ROOT = 'plan2533-no-write-worker';
const BACKUP = 'untouched previous manifest\n';
let dir: FileSystemDirectoryHandle;
let store: ProjectStore;

async function put(name: string, body: Blob | string): Promise<void> {
  const stream = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await stream.write(body);
  await stream.close();
}

async function text(name: string): Promise<string> {
  return (await (await dir.getFileHandle(name)).getFile()).text();
}

async function fixture(count: number, digest: boolean, drift = 0): Promise<RvProject> {
  const documents: RvDocumentEntry[] = [];
  for (let i = 0; i < count; i++) {
    const path = `part-${String(i).padStart(3, '0')}.glb`;
    const blob = glbWithSceneExtras({}, 128 + i * 4);
    await put(path, blob);
    const file = await (await dir.getFileHandle(path)).getFile();
    documents.push({
      id: `doc_${i}`, path, name: `Part ${i}`, sizeBytes: file.size,
      mtimeMs: file.lastModified - drift, extrasScan: EXTRAS_SCAN_GENERATION,
      ...(digest ? { sha256: await revisionOfBytes(await blob.arrayBuffer()) } : {}),
    });
  }
  const project: RvProject = {
    schemaVersion: 2, id: 'prj_worker_2533', name: 'Worker fixture', kind: 'internal', documents,
    'rv-project/library-project-migration': { at: '2026-11-20', added: false, hadLibraries: false, replaced: [] },
    'rv-project/script-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], caseMismatches: [] },
    'rv-project/connect-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], unmatched: [] },
  };
  await put('project.json', JSON.stringify(project));
  await put('project.json.bak', BACKUP);
  return project;
}

/** Observe the real protocol; optional failure is injected only after real digests arrived. */
function watchWorker(onHashed?: (worker: Worker, count: number) => void) {
  const requests: string[][] = [];
  let completed = 0;
  const post = Worker.prototype.postMessage;
  vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message: { type?: string; paths?: string[] }) {
    if (message.type === 'walk') {
      const listener = (event: MessageEvent) => {
        if (event.data?.type === 'hashed') {
          completed += 1;
          onHashed?.(this, completed);
        }
      };
      this.addEventListener('message', listener);
      this.addEventListener('error', () => this.removeEventListener('message', listener), { once: true });
    }
    if (message.type === 'hash') requests.push([...message.paths!]);
    post.call(this, message);
  });
  return { requests, completed: () => completed };
}

beforeEach(async () => {
  localStorage.clear(); clearAllScenes(); clearAllSceneOwners(); setDraftScope(null); resetProjectStore();
  await clearAllBlobs();
  const storage = await navigator.storage.getDirectory();
  await storage.removeEntry(ROOT, { recursive: true }).catch(() => {});
  dir = await storage.getDirectoryHandle(ROOT, { create: true });
  store = new ProjectStore();
});

afterEach(async () => {
  await store.closeProject();
  vi.restoreAllMocks();
  await (await navigator.storage.getDirectory()).removeEntry(ROOT, { recursive: true });
  localStorage.clear();
});

async function open(handle = dir): Promise<void> {
  expect(await store.openProjectFolder(handle, { skipPermissionRequest: true })).toBe(true);
}

describe('plan-2533 production index worker', () => {
  it('opens the cacheless incident through the real worker and only reports persisted history after a save', async () => {
    const base = await fixture(2, false);
    for (const [index, row] of base.documents!.entries()) {
      await put(row.path, glbWithSceneExtras(index ? { DocumentInfo: incidentBlockInfo } : {}));
      delete row.sizeBytes; delete row.mtimeMs; delete row.extrasScan;
      row.documentInfo = index ? incidentRowInfo : { v: 1, description: 'Synthetic missing-block text' };
    }
    await put('project.json', JSON.stringify(base));
    const original = await text('project.json');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    const worker = watchWorker();
    await open();
    expect(worker.completed()).toBe(2);
    expect(getProblems().filter(p => p.code === 'document-description-kept')).toEqual([]);
    expect(getProblems().find(p => p.code === 'document-summary-too-long')).toMatchObject({ severity: 'info', detail: expect.stringContaining('209') });
    expect(store.getSnapshot().documents.find(row => row.id === 'doc_1')!.documentInfo).toEqual(incidentRowInfo);
    await store.closeProject(); await open();
    expect(worker.completed()).toBe(2);
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(BACKUP);
    expect(writes).not.toHaveBeenCalled();
    await store.applyManifestDelta(current => ({ ...current, name: 'Persist recovered text' }));
    const saved = JSON.parse(await text('project.json')) as RvProject;
    expect(saved.documents!.every(row => row.sha256 && row.sizeBytes && row.extrasScan === EXTRAS_SCAN_GENERATION)).toBe(true);
    expect(saved.documents![1]!.documentInfo).toEqual(incidentRowInfo);
    expect(saved.documents!.every(row => row.documentInfoKept?.length === 1)).toBe(true);
    expect(getProblems().filter(p => p.code === 'document-description-kept')).toHaveLength(2);
  });

  it.each(['move', 'copy'] as const)('cacheless open then external %s retains the correct identity', async mode => {
    const base = await fixture(1, false);
    const old = base.documents![0]!;
    delete old.sizeBytes; delete old.mtimeMs; delete old.extrasScan;
    await put('project.json', JSON.stringify(base));
    const worker = watchWorker();
    await open(); await store.closeProject();
    expect(worker.completed()).toBe(1);
    await put('destination.glb', await (await dir.getFileHandle(old.path)).getFile());
    if (mode === 'move') await dir.removeEntry(old.path);
    await open();
    const rows = (JSON.parse(await text('project.json')) as RvProject).documents!;
    const destination = rows.find(row => row.path === 'destination.glb')!;
    expect(destination.id === old.id).toBe(mode === 'move');
    expect(rows).toHaveLength(mode === 'move' ? 1 : 2);
    expect(rows.some(row => row.missingSince)).toBe(false);
    expect(projectIndexStatus().writes).toBe(1);
  });

  it.each(['move', 'copy'] as const)('a memo hit participates in %s matching before path selection', async mode => {
    const project = await fixture(1, true);
    const oldRow = project.documents![0];
    const file = await (await dir.getFileHandle(oldRow.path)).getFile();
    await put('destination.glb', file);
    if (mode === 'move') await dir.removeEntry(oldRow.path);
    const destination = await (await dir.getFileHandle('destination.glb')).getFile();
    rememberHash(await hashMemoSource(dir), {
      path: 'destination.glb', size: destination.size, mtime: destination.lastModified,
    }, oldRow.sha256!);
    const worker = watchWorker();
    await open();
    const rows = (JSON.parse(await text('project.json')) as RvProject).documents!;
    const movedOrCopied = rows.find(row => row.path === 'destination.glb')!;
    expect(movedOrCopied.sha256).toBe(oldRow.sha256);
    expect(worker.requests.flat()).toEqual([]);
    if (mode === 'move') {
      expect(movedOrCopied.id).toBe(oldRow.id);
      expect(rows).toHaveLength(1);
    } else {
      expect(movedOrCopied.id).not.toBe(oldRow.id);
      expect(rows.find(row => row.path === oldRow.path)!.id).toBe(oldRow.id);
      expect(rows).toHaveLength(2);
    }
  });

  it('drift + reopen uses the session memo across distinct handles and writes nothing', async () => {
    await fixture(3, true, 10_000);
    const original = await text('project.json');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    const worker = watchWorker();
    await open();
    expect(worker.requests.flat()).toHaveLength(3);
    expect(worker.completed()).toBe(3);
    expect(projectIndexStatus().state).toBe('done');
    await store.closeProject();
    const reopenedHandle = await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT);
    await open(reopenedHandle);
    await store.closeProject();
    expect(worker.requests.flat()).toHaveLength(3);
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(BACKUP);
    expect(writes).not.toHaveBeenCalled();
  });

  it('keeps 105 digests in the memo, writes nothing, and attaches them on the first real save', async () => {
    const base = await fixture(105, false);
    const original = await text('project.json');
    const worker = watchWorker();
    const apply = vi.spyOn(store, 'applyManifestDelta');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    await open();
    expect(worker.completed()).toBe(105);
    // Run each captured pure delta against the same base to count only that batch.
    // Superseded by plan-2551: no digest delta reaches the store at any checkpoint.
    expect(apply).not.toHaveBeenCalled();
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(BACKUP);
    expect(projectIndexStatus().writes).toBe(0);
    const source = await hashMemoSource(dir);
    for (const row of base.documents!) {
      expect(memoizedHash(source, { path: row.path, size: row.sizeBytes!, mtime: row.mtimeMs })).toMatch(/^[a-f0-9]{64}$/);
    }
    await store.closeProject();
    const backup = await text('project.json.bak');
    await open();
    expect(worker.completed()).toBe(105);
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(backup);
    expect(writes).not.toHaveBeenCalled();
    await store.applyManifestDelta(current => ({ ...current, name: 'Real save' }));
    expect((JSON.parse(await text('project.json')) as RvProject).documents!.every(row => row.sha256)).toBe(true);
    expect(writes.mock.instances.map(handle => (handle as FileSystemFileHandle).name).filter(name => name === 'project.json')).toHaveLength(1);
    expect(await text('project.json.bak')).toBe(original);
  });

  it('crosses the two-second checkpoint before 50 files without a manifest write', async () => {
    await fixture(3, false);
    const original = await text('project.json');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    let offset = 0;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + offset);
    const worker = watchWorker((_worker, count) => { if (count === 1) offset = 2100; });
    const apply = vi.spyOn(store, 'applyManifestDelta');
    await open();
    expect(worker.completed()).toBe(3);
    expect(offset).toBe(2100);
    expect(apply).not.toHaveBeenCalled();
    expect(projectIndexStatus().writes).toBe(0);
    expect(projectIndexStatus().state).toBe('done');
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(BACKUP);
    expect(writes).not.toHaveBeenCalled();
  });

  it('keeps completed digests after interruption, retries the rest and reopens without more hashing', async () => {
    const base = await fixture(60, false);
    const original = await text('project.json');
    const worker = watchWorker((active, count) => {
      if (count === 53) active.dispatchEvent(new Event('error'));
    });
    await open();
    expect(worker.completed()).toBe(53);
    expect(projectIndexStatus().state).toBe('incomplete');
    expect(await text('project.json')).toBe(original);
    const source = await hashMemoSource(dir);
    expect(base.documents!.filter(row => memoizedHash(source, { path: row.path, size: row.sizeBytes!, mtime: row.mtimeMs }))).toHaveLength(53);
    expect(projectIndexStatus().writes).toBe(0);
    await store.closeProject();
    await open();
    expect(worker.requests[1]).toHaveLength(7);
    expect(worker.completed()).toBe(60);
    expect(projectIndexStatus().state).toBe('done');
    await store.closeProject();
    const backup = await text('project.json.bak');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    await open(); await store.closeProject();
    expect(worker.completed()).toBe(60);
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(backup);
    expect(writes).not.toHaveBeenCalled();
  });

  it('reuses memory-only hashes after an interrupted drift pass, then reopens without writing', async () => {
    await fixture(60, true, 10_000);
    const original = await text('project.json');
    const writes = vi.spyOn(FileSystemFileHandle.prototype, 'createWritable');
    const worker = watchWorker((active, count) => {
      if (count === 53) active.dispatchEvent(new Event('error'));
    });
    await open();
    expect(worker.completed()).toBe(53);
    expect(projectIndexStatus().state).toBe('incomplete');
    expect(await text('project.json')).toBe(original);
    await store.closeProject();
    await open();
    expect(worker.requests[1]).toHaveLength(7);
    expect(worker.completed()).toBe(60);
    expect(projectIndexStatus().state).toBe('done');
    await store.closeProject();
    await open(); await store.closeProject();
    expect(worker.completed()).toBe(60);
    expect(await text('project.json')).toBe(original);
    expect(await text('project.json.bak')).toBe(BACKUP);
    expect(writes).not.toHaveBeenCalled();
  });
});
