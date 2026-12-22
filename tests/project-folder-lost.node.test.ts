// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { assertProjectFolderAvailable, ProjectFolderLostError } from '../src/core/project/rv-project-folder-error';
import { SceneRevisionConflictError } from '../src/core/project/rv-scene-record';
import { LegacyFormatError } from '../src/core/project/rv-legacy-format';
import { asDirHandle, FakeDir, namedError } from './helpers/fake-fs-handles';

const PATH = 'Hochregal.glb';
const MESSAGE = 'The project folder is lost or unreachable — re-link it (Projects > Add an existing project folder)';
const bytes = new TextEncoder().encode('GLB:original');
const replacement = new TextEncoder().encode('GLB:edited');
const manifest = JSON.stringify({
  schemaVersion: 2, id: 'prj_lost', name: 'Customer',
  documents: [{ id: 'doc_highbay', name: 'Hochregal', path: PATH }],
});

async function fixture() {
  const root = new FakeDir('customer');
  root.seedText('project.json', manifest);
  root.seedText('project.json.bak', manifest);
  root.seedBytes(PATH, bytes);
  const backend = new FolderBackend(asDirHandle(root), { writable: true });
  await backend.readManifest();
  await backend.activate();
  const record = (await backend.readDocument(PATH))!;
  return { root, backend, revision: record.revision };
}

async function loseManifest(root: FakeDir) {
  await root.removeEntry('project.json');
  await root.removeEntry('project.json.bak');
}

describe('LOP #517: a lost project is not a deleted document', () => {
  it('an emptied project refuses the save with the named re-link error and writes nothing', async () => {
    const { root, backend, revision } = await fixture();
    await loseManifest(root);
    await root.removeEntry(PATH);

    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: revision }))
      .rejects.toMatchObject({ name: 'ProjectFolderLostError', code: 'project-folder-lost', message: MESSAGE });
    expect(root.childNames()).toEqual([]);
  });

  it('only the document is gone: keeps the exact existing conflict message', async () => {
    const { root, backend, revision } = await fixture();
    await root.removeEntry(PATH);

    const failed = backend.writeDocument(PATH, replacement, { expectedRevision: revision });
    await expect(failed).rejects.toBeInstanceOf(SceneRevisionConflictError);
    await expect(failed).rejects.toMatchObject({
      message: `"${PATH}" no longer exists — expected revision ${revision.slice(0, 12)}.`,
    });
    expect(root.has(PATH)).toBe(false);
    expect(await root.readText('project.json')).toBe(manifest);
  });

  it('detects the lost manifest even while the document still exists', async () => {
    const { root, backend } = await fixture();
    await loseManifest(root);
    // A later null read must not forget the successful read at project-open time.
    expect(await backend.readManifest()).toBeNull();
    await expect(assertProjectFolderAvailable(backend))
      .rejects.toBeInstanceOf(ProjectFolderLostError);
    expect(await root.readText(PATH)).toBe('GLB:original');
  });

  it('a stale folder handle returns the same named error', async () => {
    const { root, backend, revision } = await fixture();
    root.failures.fail({ point: 'read', error: namedError('NotFoundError', 'folder unreachable') });
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: revision }))
      .rejects.toMatchObject({ code: 'project-folder-lost', message: MESSAGE });
    expect(await root.readText(PATH)).toBe('GLB:original');
  });

  it('a backend that never had a manifest retains the missing-document conflict and a usable queue', async () => {
    const root = new FakeDir('lost');
    const backend = new FolderBackend(asDirHandle(root), { writable: true });
    await backend.activate();
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: 'e13d35e8a211' }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);
    expect(root.childNames()).toEqual([]);
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: 'create' }))
      .resolves.toHaveProperty('revision');
    expect(await root.readText(PATH)).toBe('GLB:edited');
  });

  it('an unsuccessful manifest read does not establish a linked project for preflight or CAS', async () => {
    const root = new FakeDir('plain');
    const backend = new FolderBackend(asDirHandle(root), { writable: true });
    expect(await backend.readManifest()).toBeNull();
    await backend.activate();
    await expect(assertProjectFolderAvailable(backend)).resolves.toBeUndefined();
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: 'e13d35e8a211' }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);
    expect(root.childNames()).toEqual([]);
  });

  it('an intact linked project passes preflight', async () => {
    const { backend } = await fixture();
    await expect(assertProjectFolderAvailable(backend)).resolves.toBeUndefined();
  });

  it('a legacy manifest keeps the existing format handling and missing-document conflict', async () => {
    const { root, backend, revision } = await fixture();
    root.seedText('project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_lost', name: 'Customer',
      documents: [{ id: 'doc_highbay', name: 'Hochregal', path: 'scenes/old.scene.json' }],
    }));
    await expect(backend.readManifest()).rejects.toBeInstanceOf(LegacyFormatError);
    await expect(assertProjectFolderAvailable(backend)).resolves.toBeUndefined();
    await root.removeEntry(PATH);
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: revision }))
      .rejects.toBeInstanceOf(SceneRevisionConflictError);
  });

  it('keeps existing backup recovery when the primary manifest is corrupt', async () => {
    const { root, backend, revision } = await fixture();
    root.seedText('project.json', '{torn write');
    await expect(backend.writeDocument(PATH, replacement, { expectedRevision: revision }))
      .resolves.toHaveProperty('revision');
    expect(await root.readText(PATH)).toBe('GLB:edited');
  });

  it('keeps generic retirement reads, create-only trash writes and deletes unchanged', async () => {
    const { root, backend } = await fixture();
    await loseManifest(root);
    const original = (await backend.readDocument(PATH))!;
    await backend.writeDocument(`.trash/${PATH}`, original.bytes, { expectedRevision: 'create' });
    await backend.deleteDocument(PATH);
    expect(root.has(PATH)).toBe(false);
    expect(await root.readTextAt('.trash', PATH)).toBe('GLB:original');
  });
});
