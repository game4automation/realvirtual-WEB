// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { finishLibraryDocumentSave } from '../src/core/library/library-document-edit';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

vi.mock('../src/core/library/library-project-loader', () => ({
  getLibraryProjectLoader: () => null,
}));

vi.mock('../src/core/project/rv-scene-record', async (original) => {
  const actual = await original<typeof import('../src/core/project/rv-scene-record')>();
  return { ...actual, revisionOfBytes: vi.fn(actual.revisionOfBytes) };
});

const PATH = 'models/Part.glb';
const bytes = new TextEncoder().encode('GLB:Part');

function fixture() {
  const root = new FakeDir('library-revision');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 3, id: 'prj_b', name: 'Library B',
    documents: [{ id: 'part', name: 'Part', path: PATH, custom: 'keep' }],
  }));
  const backend = new FolderBackend(asDirHandle(root), { writable: true });
  return { root, backend };
}

beforeEach(() => { vi.mocked(revisionOfBytes).mockClear(); });

describe('library save raw-byte revision (plan-2297 S1)', () => {
  it('writes the known revision to the manifest without hashing the bytes again', async () => {
    const { root, backend } = fixture();
    await backend.activate();
    const { revision } = await backend.writeDocument(PATH, bytes, { expectedRevision: 'create' });
    vi.mocked(revisionOfBytes).mockClear();

    expect(await finishLibraryDocumentSave('prj_b', backend, PATH, bytes, { revision }))
      .toEqual({ ok: true });

    const manifest = JSON.parse((await root.readText('project.json'))!);
    expect(manifest.documents[0]).toMatchObject({
      id: 'part', sha256: revision, sizeBytes: bytes.byteLength, custom: 'keep',
    });
    expect(vi.mocked(revisionOfBytes)).not.toHaveBeenCalled();
  });

  it('still hashes the bytes when no write revision is supplied, as on Retry', async () => {
    const { root, backend } = fixture();
    const actual = await vi.importActual<typeof import('../src/core/project/rv-scene-record')>(
      '../src/core/project/rv-scene-record');
    const expected = await actual.revisionOfBytes(bytes);

    expect(await finishLibraryDocumentSave('prj_b', backend, PATH, bytes)).toEqual({ ok: true });

    expect(JSON.parse((await root.readText('project.json'))!).documents[0].sha256).toBe(expected);
    expect(vi.mocked(revisionOfBytes)).toHaveBeenCalledExactlyOnceWith(bytes);
  });
});
