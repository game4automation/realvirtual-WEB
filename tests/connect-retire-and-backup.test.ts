// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — retire and backup over CONNECT (documents-projects 2, 5), the
 * writes follow decision E26.
 */

import { describe, expect, it } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { retireDocument, type DocumentManifestHost } from '../src/core/project/rv-document-ops';
import { newProject, type RvProject } from '../src/core/project/rv-project-types';
import { readManifest, updateManifestCas } from '../src/core/project/rv-project-storage';

const enc = (s: string) => new TextEncoder().encode(s);

async function setup() {
  const root = new FakeDir('Cell');
  const project: RvProject = {
    ...newProject('Cell'),
    documents: [{ id: 'doc_press', path: 'models/press.glb', name: 'Press' }],
  } as RvProject;
  root.seedText('project.json', JSON.stringify(project, null, 2));
  root.seedDir('models').seedBytes('press.glb', enc('press-v1'));
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: project.id, name: 'Cell', root });
  const dir = connectHandleFor(server, 'lpf_cell');
  await readManifest(dir);
  const backend = new FolderBackend(dir, { writable: true });
  await backend.activate();
  let current = project;
  const host: DocumentManifestHost = {
    getProject: () => current,
    getBackend: () => backend,
    async replaceManifest(next) {
      current = next;
      const written = await updateManifestCas(dir, () => next);
      current = written.project;
    },
  };
  return { root, server, backend, host, dir, project: () => current };
}

async function textAt(root: FakeDir, folder: string, name: string): Promise<string | null> {
  const dir = await root.getDirectoryHandle(folder).catch(() => null);
  return dir ? dir.readText(name) : null;
}

describe('retire over CONNECT (documents-projects 5)', () => {
  it('an unreadable CONNECT primary is not treated as absent when a backup exists', async () => {
    const root = new FakeDir('Denied');
    const project = newProject('Denied');
    root.seedText('project.json', '{ torn');
    root.seedText('project.json.bak', JSON.stringify(project));
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_denied', projectId: project.id, name: project.name, root });
    server.injectOnce(403, 'FORBIDDEN', { method: 'GET', route: '/files/project.json' });
    await expect(readManifest(connectHandleFor(server, 'lpf_denied'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(server.requests('PUT')).toEqual([]);
  });

  it.each(['corrupt', 'invalid', 'missing'] as const)('recovery from backup can overwrite a %s primary', async state => {
    const root = new FakeDir('Recovered');
    const project = newProject('Recovered');
    const backup = JSON.stringify(project, null, 2);
    root.seedText('project.json.bak', backup);
    const primary = state === 'corrupt' ? '{ a torn manifest' : state === 'invalid' ? '[]' : null;
    if (primary !== null) root.seedText('project.json', primary);
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_recovered', projectId: project.id, name: project.name, root });
    const dir = connectHandleFor(server, 'lpf_recovered');
    const read = (await readManifest(dir))!;
    expect(read.recoveredFromBackup).toBe(true);
    server.log.length = 0;
    await updateManifestCas(dir, p => ({ ...p!, name: 'Saved after recovery' }));
    expect(JSON.parse((await root.readText('project.json'))!).name).toBe('Saved after recovery');
    expect(await root.readText('project.json.bak')).toBe(backup);
    const puts = server.requests('PUT', '/lpf_recovered/files/project.json');
    expect(puts.map(p => p.status)).toEqual([200]);
    expect(puts[0].expectation).toBe('any');
  });

  it('copies the bytes into .trash first, then deliberately removes the original', async () => {
    const { root, server, host } = await setup();
    expect(await retireDocument(host, 'doc_press')).toBe(true);
    expect(await textAt(root, '.trash', 'press.glb')).toBe('press-v1');
    expect(await textAt(root, 'models', 'press.glb')).toBeNull();
    const order = server.log.filter(e => e.method === 'PUT' || e.method === 'DELETE').map(e => `${e.method} ${e.route}`);
    expect(order.indexOf('PUT /lpf_cell/files/.trash/press.glb'))
      .toBeLessThan(order.indexOf('DELETE /lpf_cell/files/models/press.glb'));
    const del = server.requests('DELETE', '/lpf_cell/files/models/press.glb')[0];
    expect(del.expectation).toBe('any');
    expect(host.getProject()!.documents ?? []).toEqual([]);
  });

  it('the manifest backup is written when the manifest changes', async () => {
    const { root, host } = await setup();
    const before = await root.readText('project.json');
    await retireDocument(host, 'doc_press');
    expect(await root.readText('project.json.bak')).toBe(before);
  });
});
