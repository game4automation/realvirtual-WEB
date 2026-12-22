// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor, connectHandleFor } from './helpers/in-memory-connect-server';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { adoptDiscoveredDocuments } from '../src/core/project/rv-asset-identity';
import { hashMatchesStat, pathsToHashBeforeAdopt } from '../src/core/project/rv-project-folder-index';
import { documentObservation, effectiveDocumentRow, hashMemoSource, invalidateHashMemo, memoizedHash, rememberHash, rememberDocumentObservation } from '../src/core/project/rv-project-hash-memo';
import { createConnectDirectoryHandle } from '../src/core/project/connect/connect-directory-handle';
import type { RvProject } from '../src/core/project/rv-project-types';

const SHA = 'a'.repeat(64);
const stat = { path: 'part.glb', size: 10, mtime: 11_000 };
function project(): RvProject {
  return { schemaVersion: 2, id: 'same-project-id', name: 'Fixture', kind: 'internal', documents: [
    { id: 'doc_part', name: 'Part', path: stat.path, sizeBytes: stat.size, mtimeMs: 1000, sha256: SHA },
  ] };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('plan-2533 source-scoped session hashes', () => {
  it('a byte change proven against a cacheless row observation remains a real stat mutation', async () => {
    const row = { id: 'd', name: 'D', path: stat.path };
    const base = { ...project(), documents: [row] };
    const source = await hashMemoSource(asDirHandle(new FakeDir('changed-observation')));
    expect((await adoptDiscoveredDocuments(base, { stats: [stat], hashOf: async () => SHA, hashMemoSource: source })).delta).toEqual([]);
    const next = { ...stat, size: 11, mtime: 12_000 };
    const changed = await adoptDiscoveredDocuments(base, { stats: [next], hashOf: async () => 'b'.repeat(64), hashMemoSource: source });
    expect(changed.delta).toEqual([{ op: 'stat', id: row.id, path: row.path, sizeBytes: next.size, mtimeMs: next.mtime, sha256: 'b'.repeat(64) }]);
  });

  it('an own move invalidates observations and hashes at both byte-operation endpoints', async () => {
    const root = new FakeDir('own-move');
    root.seedBytes(stat.path, new Uint8Array(stat.size));
    const dir = asDirHandle(root);
    const source = await hashMemoSource(dir);
    const row = { id: 'd', name: 'D', path: stat.path };
    const destination = { ...stat, path: 'destination.glb' };
    rememberDocumentObservation(source, 'p', row, stat);
    rememberHash(source, stat, SHA);
    rememberDocumentObservation(source, 'p', { ...row, id: 'target', path: destination.path }, destination);
    rememberHash(source, destination, SHA);
    const backend = new FolderBackend(dir, { writable: true });
    await backend.activate();
    try {
      await backend.writeDocument(destination.path, new Uint8Array(stat.size), { expectedRevision: 'create' });
      await backend.deleteDocument(row.path);
      expect(documentObservation(source, 'p', row)).toBeUndefined();
      expect(documentObservation(source, 'p', { ...row, id: 'target', path: destination.path })).toBeUndefined();
      expect(memoizedHash(source, stat)).toBeUndefined();
      expect(memoizedHash(source, destination)).toBeUndefined();
    } finally { await backend.deactivate(); }
  });

  it.each(['move', 'copy'] as const)('cacheless fallback open then external %s uses the same learned view as path selection', async mode => {
    const source = await hashMemoSource(asDirHandle(new FakeDir(`cacheless-${mode}`)));
    const row = { id: 'doc_part', name: 'Part', path: stat.path, unknown: { preserved: true } };
    const base: RvProject = { ...project(), documents: [row] };
    const hashOf = vi.fn(async () => SHA);
    expect((await adoptDiscoveredDocuments(base, { stats: [stat], hashOf, hashMemoSource: source })).delta).toEqual([]);
    const destination = { ...stat, path: 'moved.glb' };
    const stats = mode === 'move' ? [destination] : [stat, destination];
    expect(pathsToHashBeforeAdopt([row], stats, new Map(), { source, projectId: base.id })).toEqual(mode === 'move' ? ['moved.glb'] : []);
    const scan = await adoptDiscoveredDocuments(base, { stats, hashOf, hashMemoSource: source });
    expect(scan.delta).toEqual([expect.objectContaining(mode === 'move'
      ? { op: 'move', id: row.id, from: row.path, to: destination.path }
      : { op: 'adopt', path: destination.path })]);
    expect(base.documents).toEqual([row]);
  });

  it('does not guess an identity for ambiguous copies or a different physical source', async () => {
    const row = { id: 'doc_part', name: 'Part', path: stat.path };
    const base = { ...project(), documents: [row] };
    const source = await hashMemoSource(asDirHandle(new FakeDir('ambiguous')));
    await adoptDiscoveredDocuments(base, { stats: [stat], hashOf: async () => SHA, hashMemoSource: source });
    const destinations = ['one.glb', 'two.glb'].map(path => ({ ...stat, path }));
    for (const key of [source, 'another-source']) {
      const scan = await adoptDiscoveredDocuments(base, { stats: destinations, hashOf: async () => SHA, hashMemoSource: key });
      expect(scan.delta.filter(op => op.op === 'move')).toEqual([]);
      expect(scan.delta.filter(op => op.op === 'adopt')).toHaveLength(2);
      expect(scan.delta.some(op => op.op === 'quarantine')).toBe(true);
    }
  });

  it('rejects observations after row edits, source changes, path changes and own invalidation', async () => {
    const dir = asDirHandle(new FakeDir('observation-basis'));
    const source = await hashMemoSource(dir);
    const row = { id: 'doc_part', name: 'Part', path: stat.path };
    const remember = () => { rememberDocumentObservation(source, 'p', row, stat); rememberHash(source, stat, SHA); };
    remember();
    expect(effectiveDocumentRow(source, 'p', row)).toMatchObject({ sizeBytes: 10, mtimeMs: 11_000, sha256: SHA });
    expect(documentObservation('foreign', 'p', row)).toBeUndefined();
    expect(documentObservation(source, 'other-project', row)).toBeUndefined();
    for (const changed of [{ ...row, path: 'renamed.glb' }, { ...row, sha256: 'b'.repeat(64) }, { ...row, documentInfo: { v: 1 as const, summary: 'Foreign text' } }]) {
      remember();
      expect(documentObservation(source, 'p', changed)).toBeUndefined();
    }
    remember();
    await invalidateHashMemo(dir, row.path);
    expect(documentObservation(source, 'p', row)).toBeUndefined();
    expect(memoizedHash(source, stat)).toBeUndefined();
  });

  it.each([undefined, NaN, Infinity, -Infinity])('does not retain an observation with mtime %s', mtime => {
    const row = { id: 'd', name: 'D', path: stat.path };
    rememberDocumentObservation('finite-only', 'p', row, { ...stat, mtime });
    rememberHash('finite-only', { ...stat, mtime }, SHA);
    expect(documentObservation('finite-only', 'p', row)).toBeUndefined();
    expect(memoizedHash('finite-only', { ...stat, mtime })).toBeUndefined();
  });

  it('shares the 5000-entry LRU between observations and hashes and rejuvenates identity lookups', () => {
    const row = { id: 'keep', name: 'Keep', path: 'keep.glb' };
    const victim = { id: 'evict', name: 'Evict', path: 'evict.glb' };
    rememberDocumentObservation('bounded', 'p', row, { ...stat, path: row.path });
    rememberHash('bounded', { ...stat, path: row.path }, SHA);
    rememberDocumentObservation('bounded', 'p', victim, { ...stat, path: victim.path });
    for (let i = 0; i < 4998; i++) rememberHash('bounded', { ...stat, path: `${i}.glb` }, SHA);
    expect(documentObservation('bounded', 'p', row)?.sha256).toBe(SHA);
    rememberHash('bounded', { ...stat, path: 'extra.glb' }, SHA);
    expect(documentObservation('bounded', 'p', victim)).toBeUndefined();
    expect(documentObservation('bounded', 'p', row)?.sha256).toBe(SHA);
    expect(documentObservation('B', 'p', row)).toBeUndefined();
    expect(documentObservation('bounded', 'p', row)?.sha256).toBe(SHA); // A -> B -> A, still retained.
  });

  it('sources A and B with the same project id never share fallback hashes', async () => {
    const sourceA = await hashMemoSource(asDirHandle(new FakeDir('same-name')));
    const sourceB = await hashMemoSource(asDirHandle(new FakeDir('same-name')));
    expect(sourceA).not.toBe(sourceB);
    const hashOf = vi.fn(async () => SHA);
    for (const source of [sourceA, sourceA, sourceB, sourceB]) {
      const scan = await adoptDiscoveredDocuments(project(), { stats: [stat], hashOf, hashMemoSource: source });
      expect(scan.delta).toEqual([]);
    }
    expect(hashOf).toHaveBeenCalledTimes(2);
  });

  it('hash matches feed the same memo that the fallback and pre-adopt selection use', async () => {
    const source = await hashMemoSource(asDirHandle(new FakeDir('shared-worker-fallback')));
    expect(hashMatchesStat({ path: stat.path, size: stat.size, mtime: stat.mtime, sha256: SHA }, stat, source)).toBe(true);
    const digests = new Map([[stat.path, memoizedHash(source, stat)!]]);
    expect(pathsToHashBeforeAdopt(project().documents!, [stat], digests)).toEqual([]);
    const hashOf = vi.fn(async () => SHA);
    expect((await adoptDiscoveredDocuments(project(), { stats: [stat], hashOf, hashMemoSource: source })).delta).toEqual([]);
    expect(hashOf).not.toHaveBeenCalled();
    expect(hashMatchesStat({ path: stat.path, size: 99, mtime: stat.mtime, sha256: SHA }, stat, source)).toBe(false);
  });

  it('keys every hit by path, size and mtime, and rejects unknown stats or invalid digests', async () => {
    const source = await hashMemoSource(asDirHandle(new FakeDir('key-parts')));
    rememberHash(source, stat, SHA);
    for (const changed of [{ ...stat, path: 'copy.glb' }, { ...stat, size: 11 }, { ...stat, mtime: 12_000 }]) {
      expect(memoizedHash(source, changed)).toBeUndefined();
    }
    rememberHash(source, { ...stat, mtime: undefined }, SHA);
    rememberHash(source, { ...stat, path: 'invalid.glb' }, 'not-a-digest');
    expect(memoizedHash(source, { ...stat, mtime: undefined })).toBeUndefined();
    expect(memoizedHash(source, { ...stat, path: 'invalid.glb' })).toBeUndefined();
  });

  it('bounds hashes at 5000 entries and refreshes a hit in LRU order', async () => {
    const source = await hashMemoSource(asDirHandle(new FakeDir('lru')));
    for (let i = 0; i < 5000; i++) rememberHash(source, { ...stat, path: `${i}.glb` }, SHA);
    expect(memoizedHash(source, { ...stat, path: '0.glb' })).toBe(SHA);
    rememberHash(source, { ...stat, path: '5000.glb' }, SHA);
    expect(memoizedHash(source, { ...stat, path: '1.glb' })).toBeUndefined();
    expect(memoizedHash(source, { ...stat, path: '0.glb' })).toBe(SHA);
    expect(memoizedHash(source, { ...stat, path: '5000.glb' })).toBe(SHA);
  });

  it.each(['write', 'delete'] as const)('invalidates all old stats before a browser document %s', async verb => {
    const root = new FakeDir('own-mutation');
    root.seedText('project.json', JSON.stringify(project()));
    root.seedBytes(stat.path, new Uint8Array(stat.size));
    const dir = asDirHandle(root);
    const source = await hashMemoSource(dir);
    rememberHash(source, stat, SHA);
    rememberHash(source, { ...stat, mtime: 1000 }, SHA);
    const backend = new FolderBackend(dir, { writable: true });
    await backend.activate();
    if (verb === 'write') await backend.writeDocument(stat.path, new Uint8Array(stat.size), { expectedRevision: 'any' });
    else await backend.deleteDocument(stat.path);
    expect(memoizedHash(source, stat)).toBeUndefined();
    expect(memoizedHash(source, { ...stat, mtime: 1000 })).toBeUndefined();
  });

  it('an explicit path invalidation leaves other paths intact', async () => {
    const dir = asDirHandle(new FakeDir('invalidate-path'));
    const source = await hashMemoSource(dir);
    rememberHash(source, stat, SHA);
    rememberHash(source, { ...stat, path: 'other.glb' }, SHA);
    await invalidateHashMemo(dir, stat.path);
    expect(memoizedHash(source, stat)).toBeUndefined();
    expect(memoizedHash(source, { ...stat, path: 'other.glb' })).toBe(SHA);
  });

  it('CONNECT paths with the same project id are isolated; reopening the same path shares hits', async () => {
    const server = new InMemoryConnectServer();
    for (const id of ['a', 'b']) server.addFolder({ id, projectId: project().id, name: 'Fixture', root: new FakeDir('same-name'), canonicalPathKey: `path-${id}` });
    const a = connectHandleFor(server, 'a');
    const b = connectHandleFor(server, 'b');
    const sourceA = await hashMemoSource(a);
    const sourceB = await hashMemoSource(b);
    rememberHash(sourceA, stat, SHA);
    expect(memoizedHash(sourceB, stat)).toBeUndefined();
    expect(await hashMemoSource(connectHandleFor(server, 'a'))).toBe(sourceA);
    expect(memoizedHash(await hashMemoSource(connectHandleFor(server, 'a')), stat)).toBe(SHA);
  });

  it.each(['write', 'delete'] as const)('raw CONNECT %s invalidates root and nested handle memo entries', async verb => {
    const server = new InMemoryConnectServer();
    const root = new FakeDir('nested-mutation');
    root.seedDir('sub').seedBytes('part.glb', new Uint8Array(stat.size));
    server.addFolder({ id: 'nested', projectId: project().id, name: 'Fixture', root, canonicalPathKey: 'nested-source' });
    const dir = createConnectDirectoryHandle(clientFor(server), 'nested', 'Fixture', { canonicalPathKey: 'nested-source' });
    const sub = await dir.getDirectoryHandle('sub');
    const source = await hashMemoSource(dir);
    const nestedSource = await hashMemoSource(sub);
    rememberHash(source, { ...stat, path: 'sub/part.glb' }, SHA);
    rememberHash(nestedSource, stat, SHA);
    const backend = new FolderBackend(dir, { writable: true });
    await backend.activate();
    if (verb === 'write') await backend.writeDocument('sub/part.glb', new Uint8Array(stat.size), { expectedRevision: 'any' });
    else await backend.deleteDocument('sub/part.glb');
    expect(memoizedHash(source, { ...stat, path: 'sub/part.glb' })).toBeUndefined();
    expect(memoizedHash(nestedSource, stat)).toBeUndefined();
  });
});
