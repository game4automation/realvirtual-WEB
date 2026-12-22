// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CONNECT overwrite and create semantics (E26, documents-projects 6). */

import { describe, expect, it } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { revisionOfBytes, SceneRevisionConflictError } from '../src/core/project/rv-scene-record';
import {
  readManifest,
  writeManifest,
  writeSettingsFile,
} from '../src/core/project/rv-project-storage';
import { newProject } from '../src/core/project/rv-project-types';
import { createConnectFolderOps } from '../src/core/project/connect/connect-folder-ops';
import type { ConnectWriteExpectation } from '../src/core/project/connect/connect-folder-types';

const enc = (s: string) => new TextEncoder().encode(s);

function served() {
  const root = new FakeDir('Cell');
  const project = newProject('Cell');
  root.seedText('project.json', JSON.stringify(project, null, 2));
  root.seedDir('models').seedBytes('press.glb', enc('v1'));
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: project.id, name: 'Cell', root });
  return { root, server, project };
}

async function openBackend(server: InMemoryConnectServer): Promise<FolderBackend> {
  const backend = new FolderBackend(connectHandleFor(server, 'lpf_cell'), { writable: true });
  await backend.activate();
  return backend;
}

describe('conditional write over CONNECT (plan-2394 §2.9)', () => {
  it('successive manifest mutators apply to local content and deliberately overwrite', async () => {
    const project = newProject('Cell');
    const writes: Array<{ path: string; expectation: ConnectWriteExpectation | undefined }> = [];
    let commits = 0;
    const ops = createConnectFolderOps({
      folderId: 'lpf_cell', canonicalPathKey: 'cell',
      write: async (path, _body, expectation) => {
        writes.push({ path, expectation });
        return { revision: path === 'project.json' ? `server-revision-${++commits}` : 'backup-revision' };
      },
      remove: async () => {}, tree: async () => ({ complete: true }),
      readBlob: async () => { throw new Error('No fresh manifest read permitted'); },
    });
    ops.rememberManifest(project);
    const [first, second] = await Promise.all([
      ops.updateManifest('', p => ({ ...p!, name: 'Own first write' })),
      ops.updateManifest('', p => ({ ...p!, ownSecondField: p!.name })),
    ]);
    expect(first.revision).toBe('server-revision-1');
    expect(second.project.ownSecondField).toBe('Own first write');
    expect(second.previousRevision).not.toBeNull();
    expect(writes.filter(w => w.path === 'project.json').map(w => w.expectation)).toEqual([
      { kind: 'any' }, { kind: 'any' },
    ]);
  });

  it("create stays create-only; revision and any deliberately overwrite", async () => {
    const { server } = served();
    const backend = await openBackend(server);
    await backend.writeDocument('models/new.glb', enc('n1'), { expectedRevision: 'create' });
    await backend.writeDocument('models/new.glb', enc('n2'), { expectedRevision: await revisionOfBytes(enc('n1')) });
    await backend.writeDocument('models/new.glb', enc('n3'), { expectedRevision: 'any' });
    const puts = server.requests('PUT', '/lpf_cell/files/models/new.glb');
    expect(puts.map(p => p.expectation)).toEqual([
      'create', 'any', 'any',
    ]);
  });

  it('writing transfers no content bytes to the browser (no pre-check download)', async () => {
    const { server } = served();
    const backend = await openBackend(server);
    const read = await backend.readDocument('models/press.glb');
    server.log.length = 0;
    await backend.writeDocument('models/press.glb', enc('v2'), { expectedRevision: read!.revision });
    expect(server.contentBytesRead).toBe(0);
  });

  it('an existing create target returns the same error as a browser folder', async () => {
    const { server } = served();
    const backend = await openBackend(server);
    const error = await backend.writeDocument('models/press.glb', enc('x'), { expectedRevision: 'create' }).catch(e => e);
    expect(error).toBeInstanceOf(SceneRevisionConflictError);
    expect(error.actual).toBe(await revisionOfBytes(enc('v1')));
  });

  it('writeManifest writes the primary first, then the backup of exactly the replaced content', async () => {
    const { server, root } = served();
    const dir = connectHandleFor(server, 'lpf_cell');
    const read = await readManifest(dir);
    const before = await root.readText('project.json');
    await writeManifest(dir, { ...read!.project, name: 'Next' }, { expectedRevision: read!.revision });
    expect(server.requests('PUT').map(p => p.route)).toEqual(['/lpf_cell/files/project.json', '/lpf_cell/files/project.json.bak']);
    expect(await root.readText('project.json.bak')).toBe(before);
  });

  it('the settings file is a deliberate overwrite (R2-4)', async () => {
    const { server } = served();
    const dir = connectHandleFor(server, 'lpf_cell');
    await writeSettingsFile(dir, { a: 1 }, undefined, { kind: 'any' });
    await writeSettingsFile(dir, { a: 2 }, undefined, { kind: 'any' });
    expect(server.requests('PUT').map(p => p.expectation)).toEqual(['any', 'any']);
    await expect(writeSettingsFile(dir, { a: 3 })).rejects.toMatchObject({ name: 'ExpectationRequiredError' });
  });
});
