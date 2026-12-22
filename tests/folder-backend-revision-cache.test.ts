// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2297 S1: reuse raw-byte revisions only after a fresh matching stat. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderBackend, PRECONDITION_REVISION_CACHE } from '../src/core/project/backends/folder-backend';
import { revisionOfBytes, SceneRevisionConflictError } from '../src/core/project/rv-scene-record';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

vi.mock('../src/core/project/rv-scene-record', async (original) => {
  const actual = await original<typeof import('../src/core/project/rv-scene-record')>();
  return { ...actual, revisionOfBytes: vi.fn(actual.revisionOfBytes) };
});

const PATH = 'models/Part.glb';
const text = (value: string) => new TextEncoder().encode(value);
const hashes = vi.mocked(revisionOfBytes);

async function revisionOf(value: string): Promise<string> {
  const actual = await vi.importActual<typeof import('../src/core/project/rv-scene-record')>(
    '../src/core/project/rv-scene-record');
  return actual.revisionOfBytes(text(value));
}

async function fixture() {
  const root = new FakeDir('revision-cache');
  const models = root.seedDir('models');
  const handle = models.seedText('Part.glb', 'old');
  const getFile = handle.getFile.bind(handle);
  let lastBlob = await getFile();
  let mtime = 1000;
  let metadata = true;
  vi.spyOn(handle, 'getFile').mockImplementation(async () => {
    const blob = await getFile();
    if (blob !== lastBlob) { lastBlob = blob; mtime += 1; }
    // The shared filesystem fake deliberately has no timestamps. Supply them
    // only here, stable for a snapshot and advanced on every committed write.
    if (metadata) Object.defineProperty(blob, 'lastModified', { value: mtime, configurable: true });
    else Reflect.deleteProperty(blob, 'lastModified');
    return blob;
  });
  const backend = new FolderBackend(asDirHandle(root), { writable: true });
  await backend.activate();
  return {
    backend, root, handle,
    async foreignWrite(value: string, keepMtime = false) {
      const stream = await handle.createWritable();
      await stream.write(value);
      await stream.close();
      if (keepMtime) lastBlob = await getFile();
    },
    omitMetadata() { metadata = false; },
    async stored() { return handle.text(); },
  };
}

beforeEach(() => { hashes.mockClear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('FolderBackend revision cache (documents-projects 6, plan-2297 S1)', () => {
  it('hashes only the new bytes on the second write after its own commit', async () => {
    const { backend } = await fixture();
    const first = await backend.writeDocument(PATH, text('one'), { expectedRevision: 'any' });
    hashes.mockClear();

    const second = await backend.writeDocument(PATH, text('two'), { expectedRevision: first.revision });

    expect(hashes).toHaveBeenCalledTimes(PRECONDITION_REVISION_CACHE.trusted ? 1 : 2);
    expect(hashes.mock.calls.at(-1)![0]).toEqual(text('two'));
    expect(second.revision).toBe(await revisionOf('two'));
  });

  it.each(['0', '1'])('ignores a matching persisted row hash on a fresh backend (fast index %s)', async flag => {
    const previous = localStorage.getItem('rv-webviewer-fast-index');
    localStorage.setItem('rv-webviewer-fast-index', flag);
    try {
      const fx = await fixture();
      const oldRevision = await revisionOf('old');
      fx.root.seedText('project.json', JSON.stringify({
        schemaVersion: 3, id: 'prj_revision', name: 'Revision',
        documents: [{ id: 'doc_part', path: PATH, name: 'Part', sizeBytes: 3,
          mtimeMs: 1000, sha256: oldRevision }],
      }));
      await fx.foreignWrite('out', true);
      hashes.mockClear();
      const record = await fx.backend.readDocument(PATH);
      expect(record!.meta).toMatchObject({ sha256: oldRevision, sizeBytes: 3, mtimeMs: 1000 });
      expect(record!.bytes).toEqual(text('out'));
      expect(record!.revision).toBe(await revisionOf('out'));
      expect(record!.revision).not.toBe(oldRevision);
      expect(hashes).toHaveBeenCalledTimes(1);
      await expect(fx.backend.writeDocument(PATH, text('new'), { expectedRevision: oldRevision }))
        .rejects.toBeInstanceOf(SceneRevisionConflictError);
      expect(await fx.stored()).toBe('out');
    } finally {
      if (previous === null) localStorage.removeItem('rv-webviewer-fast-index');
      else localStorage.setItem('rv-webviewer-fast-index', previous);
    }
  });

  it('primes the CAS cache from a document read', async () => {
    const { backend } = await fixture();
    const loaded = await backend.readDocument(PATH);
    expect(loaded!.revision).toBe(await revisionOf('old'));
    expect(hashes).toHaveBeenCalledTimes(1);
    hashes.mockClear();

    await backend.writeDocument(PATH, text('new'), { expectedRevision: loaded!.revision });
    expect(hashes).toHaveBeenCalledTimes(PRECONDITION_REVISION_CACHE.trusted ? 1 : 2);
    expect(hashes.mock.calls.at(-1)![0]).toEqual(text('new'));
  });

  it('hashes the stored file in full when preconditions do not trust the cache', async () => {
    const trusted = PRECONDITION_REVISION_CACHE.trusted;
    PRECONDITION_REVISION_CACHE.trusted = false;
    try {
      const fx = await fixture();
      const loaded = await fx.backend.readDocument(PATH);
      hashes.mockClear();

      await fx.backend.writeDocument(PATH, text('new'), { expectedRevision: loaded!.revision });

      expect(hashes).toHaveBeenCalledTimes(2);
      expect(new Uint8Array(hashes.mock.calls[0][0] as ArrayBuffer)).toEqual(text('old'));
      expect(hashes.mock.calls[1][0]).toEqual(text('new'));
    } finally {
      PRECONDITION_REVISION_CACHE.trusted = trusted;
    }
  });

  it('hashes the old file in full when this backend has no cache entry', async () => {
    const { backend } = await fixture();
    await backend.writeDocument(PATH, text('new'), { expectedRevision: await revisionOf('old') });

    expect(hashes).toHaveBeenCalledTimes(2);
    expect(new Uint8Array(hashes.mock.calls[0][0] as ArrayBuffer)).toEqual(text('old'));
    expect(hashes.mock.calls[1][0]).toEqual(text('new'));
  });

  it.each([
    ['same size, newer mtime', 'out', false],
    ['different size, unchanged mtime', 'outside', true],
  ] as const)('refuses a foreign edit: %s', async (_label, value, keepMtime) => {
    const fx = await fixture();
    const loaded = await fx.backend.readDocument(PATH);
    await fx.foreignWrite(value, keepMtime);
    hashes.mockClear();

    await expect(fx.backend.writeDocument(PATH, text('new'), { expectedRevision: loaded!.revision }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);

    expect(await fx.stored()).toBe(value);
    expect(hashes).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(hashes.mock.calls[0][0] as ArrayBuffer)).toEqual(text(value));
  });

  it('falls back to hashing when timestamps are missing', async () => {
    const fx = await fixture();
    fx.omitMetadata();
    const loaded = await fx.backend.readDocument(PATH);
    hashes.mockClear();

    await fx.backend.writeDocument(PATH, text('new'), { expectedRevision: loaded!.revision });
    expect(hashes).toHaveBeenCalledTimes(2);
  });

  it('forfeits the cache when the post-write stat fails', async () => {
    const fx = await fixture();
    const original = fx.handle.createWritable.bind(fx.handle);
    vi.spyOn(fx.handle, 'createWritable').mockImplementationOnce(async () => {
      const stream = await original();
      return {
        ...stream,
        async close() {
          await stream.close();
          vi.mocked(fx.handle.getFile).mockRejectedValueOnce(new Error('stat unavailable'));
        },
      };
    });
    const first = await fx.backend.writeDocument(PATH, text('one'), { expectedRevision: 'any' });
    expect(await fx.stored()).toBe('one');
    hashes.mockClear();

    await fx.backend.writeDocument(PATH, text('two'), { expectedRevision: first.revision });
    expect(hashes).toHaveBeenCalledTimes(2);
  });

  it('reuses the written revision for rescan reads only while the fresh stat matches', async () => {
    const fx = await fixture();
    const saved = await fx.backend.writeDocument(PATH, text('one'), { expectedRevision: 'any' });
    hashes.mockClear();

    expect(await fx.backend.statDocuments()).toEqual([
      { path: PATH, size: 3, mtime: 1001 },
    ]);
    expect((await fx.backend.readDocument(PATH))!.revision).toBe(saved.revision);
    expect(hashes).not.toHaveBeenCalled();

    await fx.foreignWrite('out');
    expect((await fx.backend.readDocument(PATH))!.revision).toBe(await revisionOf('out'));
    expect(hashes).toHaveBeenCalledTimes(1);
  });

  it('does not reuse the deleted file revision after an external replacement', async () => {
    const fx = await fixture();
    const loaded = await fx.backend.readDocument(PATH);
    await fx.backend.deleteDocument(PATH);
    const models = await fx.root.getDirectoryHandle('models');
    models.seedText('Part.glb', 'out');
    hashes.mockClear();

    await expect(fx.backend.writeDocument(PATH, text('new'), { expectedRevision: loaded!.revision }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);
    expect(hashes).toHaveBeenCalledTimes(1);
    expect(await models.readText('Part.glb')).toBe('out');
  });
});
