// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { getProjectStore, resetProjectStore, type ProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { commitDocuments, type DocumentManifestHost } from '../src/core/project/rv-document-ops';
import { mergeManifestChange } from '../src/core/project/rv-manifest-row-merge';
import { adoptDiscoveredDocuments } from '../src/core/project/rv-asset-identity';
import { manifestContentEquals } from '../src/core/project/rv-manifest-content';
import { hashMemoSource, memoizedHash } from '../src/core/project/rv-project-hash-memo';
import { mergeManifest, updateManifestCas } from '../src/core/project/rv-project-storage';
import {
  EXTRAS_SCAN_GENERATION, reconcileClassificationCache, reconcileSceneExtrasCache,
} from '../src/core/project/rv-project-documents';

const a: RvDocumentEntry = { id: 'a', path: 'a.glb', name: 'A', sha256: 'OLD', sizeBytes: 10, mtimeMs: 1000 };
const b: RvDocumentEntry = { id: 'b', path: 'b.glb', name: 'B' };
const rebuilt = { ...a, sha256: 'NEW', sizeBytes: 20, mtimeMs: 2000 };
const renamed = { ...b, path: 'renamed.glb', name: 'Renamed' };

function project(documents: RvDocumentEntry[] = [a, b]): RvProject {
  return { schemaVersion: 2, id: 'prj_stale_write', name: 'Sample', canonicalName: 'sample', documents };
}

interface Internals {
  _backend: ProjectBackend | null;
  _dir: FileSystemDirectoryHandle | null;
  _project: RvProject | null;
  _userDocuments: RvDocumentEntry[];
  _foldScanCache(project: RvProject): RvProject;
}

function installStore(base: RvProject, backend: ProjectBackend, dir: FakeDir | null = null): ProjectStore {
  resetProjectStore();
  const store = getProjectStore();
  const internals = store as unknown as Internals;
  internals._backend = backend;
  internals._dir = dir ? asDirHandle(dir) : null;
  internals._project = base;
  internals._userDocuments = [];
  return store;
}

function browserHost(base: RvProject, readManifest: () => Promise<RvProject | null>) {
  let memory = base;
  const writeManifest = vi.fn(async (_next: RvProject) => {});
  const backend = { kind: 'browser', writable: true, readManifest, writeManifest } as unknown as ProjectBackend;
  const host: DocumentManifestHost = {
    getProject: () => memory,
    getBackend: () => backend,
    replaceManifest: async next => { memory = next; },
  };
  return { host, backend, writeManifest };
}

afterEach(() => { resetProjectStore(); vi.restoreAllMocks(); });

describe('review 3b: stale manifest writes', () => {
  it.each(['replaceManifest', 'commitDocuments'] as const)(
    '%s preserves rebuilt rows and unknown disk fields when another row is renamed', async verb => {
      const base = project();
      const dir = new FakeDir('manifest-merge');
      dir.seedText('project.json', JSON.stringify(base));
      // Install the same state an opened folder has, without boot-time scanning.
      const store = installStore(base, { kind: 'folder', writable: true } as ProjectBackend, dir);
      const current = { ...project([rebuilt, b]), futureSetting: { enabled: true } };
      dir.seedText('project.json', JSON.stringify(current));

      if (verb === 'commitDocuments') await commitDocuments(store, [a, renamed]);
      else await store.replaceManifest({ ...base, documents: [a, renamed] });

      const stored = JSON.parse((await dir.readText('project.json'))!) as RvProject;
      expect(stored.documents).toEqual([rebuilt, renamed]);
      expect(stored.futureSetting).toEqual({ enabled: true });
      expect(store.getProject()).toEqual(stored);
    },
  );

  it('browser document commits reject a failed read without writing', async () => {
    const { host, writeManifest } = browserHost(project(), async () => { throw new Error('read failed'); });
    await expect(commitDocuments(host, [a, renamed])).rejects.toThrow('read failed');
    expect(writeManifest).not.toHaveBeenCalled();
    expect(host.getProject()?.documents).toEqual([a, b]);
  });

  it('browser document commits merge untouched row stats and unknown fields from storage', async () => {
    const current = { ...project([rebuilt, b]), futureSetting: 'kept' };
    const { host, writeManifest } = browserHost(project(), async () => current);
    await commitDocuments(host, [a, renamed]);
    expect(writeManifest).toHaveBeenCalledExactlyOnceWith({ ...current, documents: [rebuilt, renamed] });
  });

  it('browser document commits may initialize an absent stored manifest', async () => {
    const base = project();
    const { host, writeManifest } = browserHost(base, async () => null);
    await commitDocuments(host, [a, renamed]);
    expect(writeManifest).toHaveBeenCalledExactlyOnceWith({ ...base, documents: [a, renamed] });
  });

  it('browser document commits reject a failed write before publishing rows', async () => {
    const { host, writeManifest } = browserHost(project(), async () => project());
    const failure = new Error('write failed');
    writeManifest.mockRejectedValue(failure);
    await expect(commitDocuments(host, [a, renamed])).rejects.toBe(failure);
    expect(host.getProject()?.documents).toEqual([a, b]);
  });

  it('browser applyManifestDelta rejects a failed read without applying or writing', async () => {
    const base = project();
    const { backend, writeManifest } = browserHost(base, async () => { throw new Error('read failed'); });
    const store = installStore(base, backend);
    const apply = vi.fn((current: RvProject) => ({ ...current, name: 'Changed' }));
    await expect(store.applyManifestDelta(apply)).rejects.toThrow('read failed');
    expect(apply).not.toHaveBeenCalled();
    expect(writeManifest).not.toHaveBeenCalled();
    expect(store.getProject()).toBe(base);
  });
});

describe('mergeManifestChange', () => {
  it('removes rows deleted by the verb and keeps rows added on disk', () => {
    const diskOnly = { id: 'disk', path: 'disk.glb', name: 'Disk' };
    expect(mergeManifestChange(project(), project([b]), project([rebuilt, b, diskOnly])).documents)
      .toEqual([b, diskOnly]);
  });

  it('changes and deletes only touched row fields, preserving newer stats and unknown fields', () => {
    const { name: _name, ...withoutName } = a;
    const currentRow = { ...rebuilt, futureRow: { version: 2 } };
    const base = project([a]);
    const next = project([{ ...withoutName, path: 'moved.glb' } as RvDocumentEntry]);
    const current = project([currentRow]);
    const originals = JSON.stringify([base, next, current]);
    const result = mergeManifestChange(base, next, current);
    const { name: _currentName, ...currentWithoutName } = currentRow;
    expect(result.documents).toStrictEqual([{ ...currentWithoutName, path: 'moved.glb' }]);
    expect(result.documents![0]).not.toHaveProperty('name');
    expect(JSON.stringify([base, next, current])).toBe(originals);
  });

  it('does not resurrect a changed row deleted on disk', () => {
    expect(mergeManifestChange(project(), project([a, renamed]), project([rebuilt])).documents)
      .toEqual([rebuilt]);
  });

  it('appends added rows in next order and overlays a concurrent addition without losing unknown fields', () => {
    const c = { id: 'c', path: 'c.glb', name: 'C' };
    const d = { id: 'd', path: 'd.glb', name: 'D' };
    const diskB = { ...b, name: 'Disk B', futureRow: true };
    expect(mergeManifestChange(project([a]), project([a, c, b, d]), project([rebuilt, diskB])).documents)
      .toEqual([rebuilt, { ...diskB, ...b }, c, d]);
  });

  it('uses path as the key for legacy rows without ids', () => {
    const legacy = { path: 'legacy.glb', name: 'Legacy', sha256: 'OLD' } as RvDocumentEntry;
    const current = project([{ ...legacy, sha256: 'NEW' }]);
    expect(mergeManifestChange(project([legacy]), project([{ ...legacy, name: 'Renamed' }]), current).documents)
      .toEqual([{ ...legacy, name: 'Renamed', sha256: 'NEW' }]);
    expect(mergeManifestChange(project([legacy]), project([]), current).documents).toEqual([]);
  });

  it('sets/deletes touched top-level keys and keeps current values for JSON-equal or unknown keys', () => {
    const base = { ...project(), removed: true, setting: { nested: [1, 2] } };
    const { removed: _removed, ...rest } = base;
    const next = { ...rest, name: 'New name', added: 'new', setting: { nested: [1, 2] } };
    const current = { ...base, removed: 'disk', setting: { nested: [3] }, unknown: { future: true } };
    const result = mergeManifestChange(base, next, current);
    expect(result).toMatchObject({ name: 'New name', added: 'new', setting: { nested: [3] }, unknown: { future: true } });
    expect(result).not.toHaveProperty('removed');
  });
});

describe('mtime rounding tolerance', () => {
  it('does not emit a delta for drift beyond 1 ms with the same digest and size', async () => {
    const hashOf = vi.fn(async () => a.sha256!);
    const result = await adoptDiscoveredDocuments(project([a]), {
      stats: [{ path: a.path, size: a.sizeBytes!, mtime: a.mtimeMs! + 10_000 }], hashOf,
    });
    expect(hashOf).toHaveBeenCalledExactlyOnceWith(a.path);
    expect(result.delta).toEqual([]);
  });

  it('remembers the first digest against the physical source without a stat mutation', async () => {
    const { sha256: _sha, ...row } = a;
    const source = await hashMemoSource(asDirHandle(new FakeDir('first-digest-2551')));
    const sha = 'f'.repeat(64);
    const hashOf = vi.fn(async () => sha);
    const result = await adoptDiscoveredDocuments(project([row]), {
      stats: [{ path: a.path, size: 10, mtime: 11_000 }], hashOf, hashMemoSource: source,
    });
    expect(result.delta).toEqual([]);
    expect(memoizedHash(source, { path: a.path, size: 10, mtime: 11_000 })).toBe(sha);
    const retry = await adoptDiscoveredDocuments(project([row]), {
      stats: [{ path: a.path, size: 10, mtime: 11_000 }], hashOf, hashMemoSource: source,
    });
    expect(retry.delta).toEqual([]);
    expect(hashOf).toHaveBeenCalledOnce();
  });

  it.each([-1, 1])('hash upkeep skips a row with mtime offset %i ms', async offset => {
    const row = { ...a, mtimeMs: 1000 + offset };
    const hashOf = vi.fn(async () => 'NEW');
    const result = await adoptDiscoveredDocuments(project([row]), {
      stats: [{ path: a.path, size: 10, mtime: 1000 }], hashOf,
    });
    expect(result.delta).toEqual([]);
    expect(result.hashed).toEqual([]);
    expect(hashOf).not.toHaveBeenCalled();
  });

  it.each([-2, 2])('hash upkeep rehashes a row with mtime offset %i ms', async offset => {
    const hashOf = vi.fn(async () => 'NEW');
    const result = await adoptDiscoveredDocuments(project([{ ...a, mtimeMs: 1000 + offset }]), {
      stats: [{ path: a.path, size: 10, mtime: 1000 }], hashOf,
    });
    expect(hashOf).toHaveBeenCalledExactlyOnceWith(a.path);
    expect(result.delta).toEqual([{ op: 'stat', id: a.id, path: a.path, sizeBytes: 10, mtimeMs: 1000, sha256: 'NEW' }]);
  });

  it('does not emit a stat delta when both mtimes remain unknown after hashing', async () => {
    const { mtimeMs: _mtimeMs, sha256: _sha256, ...row } = a;
    const hashOf = vi.fn(async () => null);
    const result = await adoptDiscoveredDocuments(project([row]), {
      stats: [{ path: a.path, size: 10 }], hashOf,
    });
    expect(hashOf).toHaveBeenCalledOnce();
    expect(result.delta).toEqual([]);
  });

  it.each([-2, -1, 1, 2])('classification and extras scans handle mtime offset %i ms', async offset => {
    const row = { ...a, mtimeMs: 1000 + offset, extrasScan: EXTRAS_SCAN_GENERATION };
    const stats = [{ path: a.path, size: 10, mtime: 1000 }];
    const readClassification = vi.fn(async () => null);
    const readExtras = vi.fn(async () => null);
    const classification = await reconcileClassificationCache([row], { stats, readClassification });
    const extras = await reconcileSceneExtrasCache([row], { stats, readExtras });
    if (Math.abs(offset) <= 1) {
      expect(classification.documents[0]).toBe(row);
      expect(extras.documents[0]).toBe(row);
      expect(classification.read).toEqual([]);
      expect(extras.read).toEqual([]);
      expect(readClassification).not.toHaveBeenCalled();
      expect(readExtras).not.toHaveBeenCalled();
    } else {
      expect(classification.read).toEqual([a.path]);
      expect(extras.read).toEqual([a.path]);
      expect(readClassification).toHaveBeenCalledExactlyOnceWith(a.path);
      expect(readExtras).toHaveBeenCalledExactlyOnceWith(a.path);
    }
  });

  it.each([-2, -1, 1, 2])('scan-cache folding handles mtime offset %i ms', offset => {
    const store = installStore(project(), { kind: 'folder', writable: true } as ProjectBackend);
    const internals = store as unknown as Internals;
    internals._userDocuments = [{ ...a, mtimeMs: 1000 + offset, extrasScan: EXTRAS_SCAN_GENERATION }];
    // Omit the digest so only the size/mtime evidence controls the marker.
    const { sha256: _sha256, ...row } = a;
    const folded = internals._foldScanCache(project([row]));
    expect(folded.documents![0].extrasScan).toBe(Math.abs(offset) <= 1 ? EXTRAS_SCAN_GENERATION : undefined);
  });
});

describe('plan-2533 manifest no-op CAS', () => {
  function fixture() {
    const dir = new FakeDir('no-op-cas');
    const current = { ...project([a]), modifiedAt: '2026-01-01', future: { z: 1, a: [2, 3] } };
    const text = JSON.stringify(current); // Deliberately different from writer formatting.
    const primary = dir.seedText('project.json', text);
    const backup = dir.seedText('project.json.bak', 'previous backup');
    const writes = [vi.spyOn(primary, 'createWritable'), vi.spyOn(backup, 'createWritable')];
    return { dir, current, text, writes };
  }

  it('compares canonical content and returns the read revision without touching either file', async () => {
    const h = fixture();
    const result = await updateManifestCas(asDirHandle(h.dir), current => ({
      ...current!, modifiedAt: 'later', future: { a: [2, 3], z: 1 },
    }));
    expect(result.revision).toBe(result.previousRevision);
    expect(result.project).toEqual(h.current);
    expect(await h.dir.readText('project.json')).toBe(h.text);
    expect(await h.dir.readText('project.json.bak')).toBe('previous backup');
    h.writes.forEach(write => expect(write).not.toHaveBeenCalled());
  });

  it('retries a foreign write during a no-op apply, then returns the newer state without writing', async () => {
    const h = fixture();
    const foreign = { ...h.current, name: 'Foreign writer', unknown: { kept: true } };
    const foreignText = JSON.stringify(foreign);
    let attempts = 0;
    const apply = vi.fn(async (current: RvProject | null) => {
      if (++attempts === 1) h.dir.seedText('project.json', foreignText);
      return { ...current!, modifiedAt: 'ignored' };
    });
    const mutations = vi.spyOn(h.dir.failures, 'check');
    const result = await updateManifestCas(asDirHandle(h.dir), apply);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(result.project).toEqual(foreign);
    expect(result.revision).toBe(result.previousRevision);
    expect(await h.dir.readText('project.json')).toBe(foreignText);
    expect(mutations.mock.calls.filter(([point]) => point === 'write')).toEqual([]);
  });

  it('counts row timestamps and unknown nested modifiedAt fields as content', async () => {
    const h = fixture();
    expect(manifestContentEquals(h.current, { ...h.current, modifiedAt: 'later' })).toBe(true);
    expect(manifestContentEquals(h.current, { ...h.current, future: { modifiedAt: 'later' } })).toBe(false);
    const result = await updateManifestCas(asDirHandle(h.dir), current => ({
      ...current!, documents: current!.documents!.map(row => ({ ...row, modifiedAt: 'row changed' })),
    }));
    expect(result.revision).not.toBe(result.previousRevision);
    expect(result.project.documents![0].modifiedAt).toBe('row changed');
    expect(result.project.future).toEqual(h.current.future);
    h.writes.forEach(write => expect(write).toHaveBeenCalledOnce());
  });

  it('detects in-place mutators without losing the original comparison', async () => {
    const h = fixture();
    const result = await updateManifestCas(asDirHandle(h.dir), current => {
      current!.documents![0].modifiedAt = 'in-place edit';
      return current!;
    });
    expect(result.revision).not.toBe(result.previousRevision);
    expect(h.current.documents![0]).not.toHaveProperty('modifiedAt');
  });

  it('stamps merges only for real content changes and preserves unknown fields', () => {
    const h = fixture();
    expect(mergeManifest(h.current, { documents: [{ ...a }], modifiedAt: 'ignored' })).toEqual(h.current);
    const changed = mergeManifest(h.current, { documents: [{ ...a, modifiedAt: 'row stamp' }], modifiedAt: 'new stamp' });
    expect(changed.modifiedAt).toBe('new stamp');
    expect(changed.future).toEqual(h.current.future);
    expect(mergeManifest(project(), {})).not.toHaveProperty('modifiedAt');
  });
});
