// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 rework 2, item 3a — on a CONNECT folder "already gone" is only a CONFIRMED not-found.
 * Offline, locked, denied propagate, and no manifest row is removed for a file that may still exist.
 */

import { describe, expect, it } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { RVProjectFolderWriter } from '../src/core/project/rv-project-folder-writer';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { retireDocument, type DocumentManifestHost } from '../src/core/project/rv-document-ops';
import { readManifest } from '../src/core/project/rv-project-storage';
import type { RvProject } from '../src/core/project/rv-project-types';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';

const enc = (s: string) => new TextEncoder().encode(s);
const manifest = (): RvProject => ({
  schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [{ id: 'doc_a', path: 'models/a.glb', name: 'A' }],
} as unknown as RvProject);

function served() {
  const root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify(manifest(), null, 2));
  root.seedDir('models').seedBytes('a.glb', enc('v1'));
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  return { root, server, dir: connectHandleFor(server, 'lpf_cell') };
}

/** Read the project before the writer starts. */
async function readOpened(dir: FileSystemDirectoryHandle): Promise<void> {
  await readManifest(dir);
}

describe('confirmed absence only (rework 2, 3a)', () => {
  it('a saved manifest with one failed deletion reports that deletion, not a failed project-list update', async () => {
    const { root, server, dir } = served();
    (await root.getDirectoryHandle('models')).seedBytes('b.glb', enc('v2'));
    let host: RvProject = { ...manifest(), documents: [
      { id: 'doc_a', path: 'models/a.glb', name: 'A', revision: await revisionOfBytes(enc('v1')) },
      { id: 'doc_b', path: 'models/b.glb', name: 'B', revision: await revisionOfBytes(enc('v2')) },
    ] };
    root.seedText('project.json', JSON.stringify(host));
    await readOpened(dir);
    const writer = new RVProjectFolderWriter({
      getDirectory: () => dir, getManifest: () => host, setManifest: p => { host = p; }, readScene: () => null,
    }, 60_000);
    server.injectOnce(403, 'FORBIDDEN', { method: 'DELETE', route: '/files/models/b.glb' });
    try {
      writer.handleMutation({ type: 'delete', id: 'doc_a' } as never);
      writer.handleMutation({ type: 'delete', id: 'doc_b' } as never);
      await writer.flush();
      expect(writer.getStatus().error).toMatch(/"models\/b.glb" was not deleted/);
      expect(writer.getStatus().error).not.toMatch(/project list not updated/);
      expect(JSON.parse((await root.readText('project.json'))!).documents.map((d: { id: string }) => d.id)).toEqual(['doc_b']);
      expect(server.requests('PUT', '/lpf_cell/files/project.json').map(r => r.status)).toEqual([200]);
      expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBeNull();
      expect(await (await root.getDirectoryHandle('models')).readText('b.glb')).toBe('v2');
    } finally { writer.dispose(); }
  });

  it('folder writer: a denied deletion keeps the row and reports it; nothing is deleted', async () => {
    const { root, server, dir } = served();
    await readOpened(dir);
    let host = manifest();
    const writer = new RVProjectFolderWriter({
      getDirectory: () => dir, getManifest: () => host, setManifest: p => { host = p; }, readScene: () => null,
    }, 0);
    server.injectOnce(403, 'FORBIDDEN', { method: 'DELETE', route: '/files/models/a.glb' });
    writer.handleMutation({ type: 'delete', id: 'doc_a' } as never);
    await writer.flush();
    expect(writer.getStatus().error).toMatch(/was not deleted/);
    expect(host.documents?.map(d => d.id)).toEqual(['doc_a']);
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('v1');
    writer.dispose();
  });

  it('folder writer: a confirmed not-found removes the row', async () => {
    const { root, dir } = served();
    await (await root.getDirectoryHandle('models')).removeEntry('a.glb');
    await readOpened(dir);
    let host = manifest();
    const writer = new RVProjectFolderWriter({
      getDirectory: () => dir, getManifest: () => host, setManifest: p => { host = p; }, readScene: () => null,
    }, 0);
    writer.handleMutation({ type: 'delete', id: 'doc_a' } as never);
    await writer.flush();
    expect(writer.getStatus().error).toBeNull();
    expect(host.documents ?? []).toEqual([]);
    writer.dispose();
  });

  it('retireDocument: a failed read on CONNECT keeps the row (nothing is retired, nothing dropped)', async () => {
    const { root, server, dir } = served();
    const backend = new FolderBackend(dir, { writable: true });
    await backend.activate();
    let current = manifest();
    const host: DocumentManifestHost = {
      getProject: () => current, getBackend: () => backend, replaceManifest: async next => { current = next; },
    };
    server.injectOnce(403, 'FORBIDDEN', { method: 'GET', route: '/files/models/a.glb' });
    await expect(retireDocument(host, 'doc_a')).rejects.toMatchObject({ name: 'ConnectFolderError' });
    expect(current.documents?.map(d => d.id)).toEqual(['doc_a']);
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('v1');
  });

  it('deleting a missing file is idempotent', async () => {
    const { root, dir } = served();
    const backend = new FolderBackend(dir, { writable: true });
    await backend.activate();
    await (await root.getDirectoryHandle('models')).removeEntry('a.glb');
    await expect(backend.deleteDocument('models/a.glb')).resolves.toBeUndefined();
  });

});
