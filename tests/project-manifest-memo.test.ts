// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { glbWithSceneExtras, seedBlob } from './helpers/glb-scene-extras';
import { hashMemoSource, rememberDocumentObservation, rememberHash } from '../src/core/project/rv-project-hash-memo';
import { attachFolderManifestMemo } from '../src/core/project/rv-project-manifest-memo';
import { readManifest, updateManifestCas, writeManifest } from '../src/core/project/rv-project-storage';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';
import { RVProjectFolderWriter } from '../src/core/project/rv-project-folder-writer';
import { writeActiveId } from '../src/core/hmi/scene/rv-scene-storage';
import { EXTRAS_SCAN_GENERATION } from '../src/core/project/rv-project-documents';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';

const SHA = 'a'.repeat(64);
const MTIME = 11_000;
const BACKUP = 'prior backup\n';

async function fixture(connect = false) {
  const root = new FakeDir('memo-writer');
  const blob = glbWithSceneExtras({}, 128, MTIME);
  await seedBlob(root, 'part.glb', blob);
  const base: RvProject = { schemaVersion: 2, id: 'p', name: 'Memo fixture', kind: 'internal', future: { kept: true }, documents: [
    { id: 'd', path: 'part.glb', name: 'Part', documentInfo: { v: 1, summary: 'Authored row' }, futureRow: { kept: true } },
  ] };
  root.seedText('project.json', JSON.stringify(base));
  root.seedText('project.json.bak', BACKUP);
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'memo', projectId: base.id, name: 'Fixture', root, canonicalPathKey: `source-${crypto.randomUUID()}` });
  server.setLastModified(blob, MTIME);
  const dir = connect ? connectHandleFor(server, 'memo') : asDirHandle(root);
  const read = (await readManifest(dir))!;
  const row = read.project.documents![0]!;
  const source = await hashMemoSource(dir);
  const stat = { path: row.path, size: blob.size, mtime: MTIME };
  const scanned: RvDocumentEntry = { ...row, sizeBytes: blob.size, mtimeMs: MTIME, extrasScan: EXTRAS_SCAN_GENERATION,
    documentInfo: { v: 1 as const, summary: 'Different file text' } };
  rememberDocumentObservation(source, base.id, row, stat, scanned);
  rememberHash(source, stat, SHA);
  return { root, dir, base: read.project, source, stat, row, scanned, server };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('plan-2551 guarded attachment at every writer boundary', () => {
  it.each(['write', 'update'] as const)('an uninitialized direct CONNECT %s still recognizes an identical candidate', async verb => {
    const h = await fixture(true);
    const fresh = connectFolderOf(connectHandleFor(h.server, 'memo'))!.ops;
    const original = await h.root.readText('project.json');
    h.server.log.length = 0;
    if (verb === 'write') await fresh.writeManifest('', h.base);
    else {
      const result = await fresh.updateManifest('', current => ({ ...current!, modifiedAt: 'ignored' }));
      expect(result.project).toEqual(h.base);
      expect(result.revision).toBe(result.previousRevision);
    }
    expect(await h.root.readText('project.json')).toBe(original);
    expect(await h.root.readText('project.json.bak')).toBe(BACKUP);
    expect(h.server.requests('PUT')).toEqual([]);
  });

  it.each([
    ['browser', 'write'], ['browser', 'update'], ['browser', 'writer'],
    ['CONNECT', 'write'], ['CONNECT', 'update'], ['CONNECT', 'ops-write'], ['CONNECT', 'ops-update'], ['CONNECT', 'writer'],
  ] as const)('%s %s: no-op 0 writes, real mutation 1 enriched write', async (kind, verb) => {
    const h = await fixture(kind === 'CONNECT');
    const before = await h.root.readText('project.json');
    const mutations = vi.spyOn(h.root.failures, 'check');
    const ops = connectFolderOf(h.dir)?.ops;
    const run = async (change: boolean) => {
      const candidate = { ...h.base, ...(change ? { activeSceneId: h.row.id } : {}), modifiedAt: 'ignored' };
      if (verb === 'write') await writeManifest(h.dir, candidate);
      else if (verb === 'update') await updateManifestCas(h.dir, () => candidate);
      else if (verb === 'ops-write') await ops!.writeManifest('', candidate);
      else if (verb === 'ops-update') await ops!.updateManifest('', () => candidate);
      else {
        writeActiveId(change ? h.row.id : null);
        // Match the absent active id in the baseline for the no-op writer case.
        if (!change) {
          await writeManifest(h.dir, { ...h.base, activeSceneId: null });
          h.base = (await readManifest(h.dir))!.project;
          h.root.seedText('project.json.bak', BACKUP);
          mutations.mockClear();
        }
        const host = { getDirectory: () => h.dir, getManifest: () => h.base,
          setManifest: (project: RvProject) => { h.base = project; } };
        const writer = new RVProjectFolderWriter(host);
        try { writer.handleMutation({ type: 'active', id: change ? h.row.id : null }); await writer.flush(); }
        finally { writer.dispose(); }
      }
    };
    // The folder-writer baseline has a nullable active id; prepare it before
    // learning the observation so no setup write consumes the memo.
    if (verb === 'writer') {
      h.base.activeSceneId = null;
      h.root.seedText('project.json', JSON.stringify(h.base));
      ops?.rememberManifest(h.base, true);
    }
    const original = verb === 'writer' ? await h.root.readText('project.json') : before;
    await run(false);
    expect(await h.root.readText('project.json')).toBe(original);
    expect(await h.root.readText('project.json.bak')).toBe(BACKUP);
    expect(mutations.mock.calls.filter(([point]) => point === 'write')).toEqual([]);
    await run(true);
    const saved = JSON.parse((await h.root.readText('project.json'))!) as RvProject;
    expect(saved.documents![0]).toMatchObject({ sizeBytes: h.stat.size, mtimeMs: MTIME, sha256: SHA, extrasScan: EXTRAS_SCAN_GENERATION,
      futureRow: { kept: true }, documentInfo: { summary: 'Different file text' },
      documentInfoKept: [{ summary: 'Authored row', reason: 'different-in-file' }],
    });
    expect(saved.future).toEqual({ kept: true });
    expect(mutations.mock.calls.filter(([point, name]) => point === 'write' && name === 'project.json')).toHaveLength(1);
    expect(await h.root.readText('project.json.bak')).toBe(original);
    if (verb === 'writer') expect(h.base).toEqual(saved);
  });

  it.each(['bytes', 'newer row', 'path', 'id', 'source'] as const)('rejects stale attachment after %s changed', async change => {
    const h = await fixture();
    let original = structuredClone(h.base);
    let dir = h.dir;
    if (change === 'bytes') await seedBlob(h.root, 'part.glb', glbWithSceneExtras({}, 256, MTIME + 1));
    if (change === 'newer row') original.documents![0] = { ...h.row, sizeBytes: 999, sha256: 'b'.repeat(64), documentInfo: { v: 1, summary: 'Foreign text' }, documentInfoKept: [{ summary: 'Foreign history', reason: 'missing-in-file', keptAt: 'now' }] };
    if (change === 'path') original.documents![0]!.path = 'renamed.glb';
    if (change === 'id') original.documents![0]!.id = 'new-id';
    if (change === 'source') dir = asDirHandle(new FakeDir('other physical source'));
    const candidate = { ...original, name: 'Real mutation' };
    const result = await attachFolderManifestMemo(dir, original, candidate);
    expect(result).toEqual(candidate);
    expect(result.documents![0]!.documentInfo).toEqual(original.documents![0]!.documentInfo);
    expect(result.documents![0]!.documentInfoKept).toEqual(original.documents![0]!.documentInfoKept);
  });

  it('refreshes CONNECT metadata before attachment even inside the tree cache TTL', async () => {
    const h = await fixture(true);
    await seedBlob(h.root, 'part.glb', glbWithSceneExtras({}, 256, MTIME + 100));
    await updateManifestCas(h.dir, current => ({ ...current!, name: 'Real change' }));
    const saved = JSON.parse((await h.root.readText('project.json'))!) as RvProject;
    expect(saved.documents![0]).toEqual(h.row);
  });

  it('rechecks a CAS retry against newer text, history and metadata instead of attaching an old scan', async () => {
    const h = await fixture();
    let first = true;
    const foreign = { ...h.base, documents: [{ ...h.row, sizeBytes: 999, sha256: 'b'.repeat(64),
      documentInfo: { v: 1 as const, summary: 'Newer text' }, futureRow: { foreign: true },
      documentInfoKept: [{ summary: 'Newer history', reason: 'missing-in-file' as const, keptAt: 'now' }] }] };
    const result = await updateManifestCas(h.dir, current => {
      if (first) { first = false; h.root.seedText('project.json', JSON.stringify(foreign)); }
      return { ...current!, name: 'Save' };
    });
    expect(result.project.documents).toEqual(foreign.documents);
    expect(JSON.parse((await h.root.readText('project.json'))!).documents).toEqual(foreign.documents);
  });

});
