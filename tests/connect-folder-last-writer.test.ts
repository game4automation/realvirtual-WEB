// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';

const enc = (text: string) => new TextEncoder().encode(text);
let server: InMemoryConnectServer;
let root: FakeDir;
let first: ProjectStore;
let second: ProjectStore;

beforeEach(() => {
  localStorage.clear();
  resetProjectStore();
  root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_cell', name: 'Cell', futureField: 'preserved',
    documents: [{ id: 'doc_a', name: 'A', path: 'models/a.glb' }],
  }));
  root.seedDir('models').seedBytes('a.glb', enc('original'));
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  _setConnectFolderClientForTests(clientFor(server));
  first = new ProjectStore();
  second = new ProjectStore();
});

afterEach(async () => {
  await second.closeProject();
  await first.closeProject();
  _setConnectFolderClientForTests(null);
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('CONNECT folders, decision E26 (documents-projects 6, 7, 9)', () => {
  it('opens and saves document bytes and the manifest without any file dialog', async () => {
    const directoryPicker = vi.fn(() => { throw new Error('Unexpected directory dialog'); });
    const savePicker = vi.fn(() => { throw new Error('Unexpected save dialog'); });
    vi.stubGlobal('showDirectoryPicker', directoryPicker);
    vi.stubGlobal('showSaveFilePicker', savePicker);
    expect(await first.openConnectFolder('lpf_cell')).toBe(true);
    const backend = first.getBackend()!;
    expect(new TextDecoder().decode((await backend.readDocument('models/a.glb'))!.bytes)).toBe('original');
    await backend.writeDocument('models/a.glb', enc('saved'), { expectedRevision: 'any' });
    await first.applyManifestDelta(p => ({ ...p, name: 'Saved project' }));
    await backend.flush();
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('saved');
    expect(JSON.parse((await root.readText('project.json'))!)).toMatchObject({ name: 'Saved project', futureField: 'preserved' });
    expect(first.getSnapshot().diskError).toBeNull();
    expect(directoryPicker).not.toHaveBeenCalled();
    expect(savePicker).not.toHaveBeenCalled();
  });

  it('the second writer saves over stale document and manifest state without an error or a retry', async () => {
    expect(await first.openConnectFolder('lpf_cell')).toBe(true);
    expect(await second.openConnectFolder('lpf_cell')).toBe(true);
    const a = first.getBackend()!;
    const b = second.getBackend()!;
    const stale = (await b.readDocument('models/a.glb'))!.revision;
    server.log.length = 0;
    await a.writeDocument('models/a.glb', enc('first write'), { expectedRevision: stale });
    await first.applyManifestDelta(p => ({ ...p, name: 'First writer', firstOnly: 'outside the second session' }));
    await b.readManifest();
    expect(second.getProject()!.name).toBe('Cell');
    await b.writeDocument('models/a.glb', enc('second write'), { expectedRevision: stale });
    await second.applyManifestDelta(p => ({ ...p, name: 'Second writer' }));
    expect(await (await root.getDirectoryHandle('models')).readText('a.glb')).toBe('second write');
    expect(JSON.parse((await root.readText('project.json'))!).name).toBe('Second writer');
    expect(JSON.parse((await root.readText('project.json'))!).firstOnly).toBeUndefined();
    expect(first.getProject()!.name).toBe('First writer');
    expect(first.getSnapshot().diskError).toBeNull();
    expect(second.getSnapshot().diskError).toBeNull();
    for (const path of ['models/a.glb', 'project.json']) {
      expect(server.requests('PUT', `/lpf_cell/files/${path}`).map(r => [r.status, r.expectation]))
        .toEqual([[200, 'any'], [200, 'any']]);
    }
    expect(server.log.some(r => r.route.includes('/revision/'))).toBe(false);
    await first.closeProject();
    expect(await first.openConnectFolder('lpf_cell')).toBe(true);
    expect(first.getProject()!.name).toBe('Second writer');
  });
});
