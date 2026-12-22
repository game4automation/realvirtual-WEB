// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { openFolderIndex, type FolderIndexSession } from '../src/core/project/rv-project-folder-index';
import { projectIndexStatus, updateProjectIndexStatus } from '../src/core/project/rv-project-index-status';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

// Control worker I/O at phase boundaries; exercise the real store, adopt and
// manifest CAS. No sleeps or timeout changes are needed to force these races.
vi.mock('../src/core/project/rv-project-folder-index', async original => {
  const actual = await original<typeof import('../src/core/project/rv-project-folder-index')>();
  return { ...actual, openFolderIndex: vi.fn() };
});

const opening = vi.mocked(openFolderIndex);
const body = (value: string) => new TextEncoder().encode(value);
let store: ProjectStore;

function folder(id: string, documents: Partial<RvDocumentEntry>[] = []): FakeDir {
  const root = new FakeDir(id);
  root.seedText('project.json', JSON.stringify({ schemaVersion: 3, id, name: id, documents }));
  return root;
}

async function rows(root: FakeDir): Promise<RvDocumentEntry[]> {
  return (JSON.parse((await root.readText('project.json'))!) as RvProject).documents as RvDocumentEntry[];
}

function session(stats: FolderIndexSession['stats'] = []): FolderIndexSession {
  return {
    incomplete: false, stats, extras: new Map(stats.map(s => [s.path, null])),
    hash: vi.fn(async () => 'done' as const), dispose: vi.fn(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  clearAllScenes();
  clearAllSceneOwners();
  setDraftScope(null);
  resetProjectStore();
  opening.mockReset();
  store = new ProjectStore();
});
afterEach(async () => { await store.closeProject(); vi.restoreAllMocks(); });

describe('plan-786 indexed adopt failures', () => {
  it.each(['skipped', 'different stat', 'invalid digest'] as const)(
    'retains old stats after a required hash is %s and hashes again on the next open', async failure => {
      const oldHash = await revisionOfBytes(body('old'));
      const newHash = await revisionOfBytes(body('changed'));
      const root = folder('prj_retry', [{
        id: 'doc_a', name: 'a', path: 'a.glb', sizeBytes: 3, mtimeMs: 1, sha256: oldHash,
      }]);
      root.seedText('a.glb', 'changed');
      const stat = { path: 'a.glb', size: 7, mtime: 10 };
      const failed = session([stat]);
      const calls: string[][] = [];
      failed.hash = async (paths, onHashed) => {
        calls.push([...paths]);
        if (failure !== 'skipped') onHashed({ ...stat,
          mtime: failure === 'different stat' ? 11 : 10,
          sha256: failure === 'invalid digest' ? 'broken' : newHash,
        });
        return 'done';
      };
      opening.mockResolvedValueOnce(failed);
      expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
      expect(calls).toEqual([['a.glb']]);
      expect((await rows(root))[0]).toMatchObject({ sizeBytes: 3, mtimeMs: 1, sha256: oldHash });
      expect(projectIndexStatus().state).toBe('incomplete');
      await store.closeProject();

      const retry = session([stat]);
      retry.hash = vi.fn(async (paths, onHashed) => {
        for (const path of paths) onHashed({ ...stat, path, sha256: newHash });
        return 'done' as const;
      });
      opening.mockResolvedValueOnce(retry);
      expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
      expect(retry.hash).toHaveBeenCalledWith(['a.glb'], expect.any(Function));
      expect((await rows(root))[0]).toMatchObject({ id: 'doc_a', sizeBytes: 7, mtimeMs: 10, sha256: newHash });
    },
  );

  it('defers an unverified move candidate and preserves its id on retry', async () => {
    const sha256 = await revisionOfBytes(body('old'));
    const root = folder('prj_move_retry', [{
      id: 'doc_moved', name: 'part', path: 'old.glb', sizeBytes: 3, mtimeMs: 1, sha256,
    }]);
    root.seedText('new.glb', 'old');
    const stat = { path: 'new.glb', size: 3, mtime: 10 };
    opening.mockResolvedValueOnce(session([stat]));
    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    expect(await rows(root)).toEqual([
      expect.objectContaining({ id: 'doc_moved', path: 'old.glb', sizeBytes: 3, mtimeMs: 1, sha256 }),
    ]);
    await store.closeProject();
    const retry = session([stat]);
    retry.hash = async (paths, onHashed) => {
      for (const path of paths) onHashed({ ...stat, path, sha256 });
      return 'done';
    };
    opening.mockResolvedValueOnce(retry);
    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    expect(await rows(root)).toEqual([
      expect.objectContaining({ id: 'doc_moved', path: 'new.glb', sha256 }),
    ]);
  });

  it.each([
    ['size', 'longer', 10],
    ['mtime', 'new', 20],
  ] as const)('keeps a save with changed %s between hashing and the digest batch write', async (_field, saved, mtimeMs) => {
    // plan-2551: first learning now belongs to a cacheless existing row; a new
    // adoption already carries its digest in the registration write. Keep the
    // original save/interruption boundary and every saved-byte/stat assertion.
    const root = folder('prj_save_race', [{ id: 'doc_save', name: 'A', path: 'a.glb' }]);
    root.seedText('a.glb', 'old');
    const mutations = vi.spyOn(root.failures, 'check');
    const oldHash = await revisionOfBytes(body('old'));
    const savedHash = await revisionOfBytes(body(saved));
    const index = session([{ path: 'a.glb', size: 3, mtime: 10 }]);
    let savedId = '';
    index.hash = async (paths, onHashed) => {
      if (paths.length === 0) return 'done'; // pre-adopt
      expect(paths).toEqual(['a.glb']);
      onHashed({ path: 'a.glb', size: 3, mtime: 10, sha256: oldHash });
      // A real document write plus the save's row update, after the digest
      // was produced but before the pending (<50 files) batch is flushed.
      await store.getBackend()!.writeDocument('a.glb', body(saved), { expectedRevision: 'any' });
      await store.applyManifestDelta(current => ({
        ...current,
        documents: current.documents!.map(row => {
          savedId = row.id;
          return { ...row, sizeBytes: saved.length, mtimeMs, sha256: savedHash };
        }),
      }));
      return 'done';
    };
    opening.mockResolvedValueOnce(index);
    expect(await store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
    expect(await rows(root)).toEqual([
      expect.objectContaining({ id: savedId, sizeBytes: saved.length, mtimeMs, sha256: savedHash }),
    ]);
    expect(await root.readText('a.glb')).toBe(saved);
    expect(mutations.mock.calls.filter(([point, name]) => point === 'write' && name === 'project.json')).toHaveLength(1);
  });
});

describe('plan-786 store cancellation during the walk', () => {
  it.each(['close', 'open B'] as const)('does not adopt A or change the status after %s', async action => {
    const a = folder('prj_A');
    a.seedText('a.glb', 'aaa');
    const b = folder('prj_B');
    const walking = deferred<void>();
    const finishA = deferred<FolderIndexSession>();
    let abort!: AbortSignal;
    opening.mockImplementationOnce(async (_dir, _rows, opts) => {
      abort = opts!.signal!;
      updateProjectIndexStatus({ state: 'walking', files: 1 });
      walking.resolve();
      return finishA.promise;
    });
    const openA = store.openProjectFolder(asDirHandle(a), { skipPermissionRequest: true });
    await walking.promise;
    if (action === 'close') await store.closeProject();
    else {
      opening.mockImplementationOnce(async () => {
        updateProjectIndexStatus({ state: 'walking', files: 7 });
        return session();
      });
      expect(await store.openProjectFolder(asDirHandle(b), { skipPermissionRequest: true })).toBe(true);
    }
    expect(abort.aborted).toBe(true);
    const status = projectIndexStatus();
    const late = session([{ path: 'a.glb', size: 3, mtime: 10 }]);
    finishA.resolve(late);
    expect(await openA).toBe(false);
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(late.hash).not.toHaveBeenCalled();
    expect(await rows(a)).toEqual([]);
    expect(await rows(b)).toEqual([]);
    expect(store.getSnapshot().project?.id ?? null).toBe(action === 'close' ? null : 'prj_B');
    expect(projectIndexStatus()).toEqual(status);
    expect(status.state).toBe(action === 'close' ? 'idle' : 'done');
  });
});
