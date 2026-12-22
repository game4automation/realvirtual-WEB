// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CONNECT save reporting and own transfer writes (documents-projects 2, 5, 7). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { getProjectStore, ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { clearAllScenes, writeScene } from '../src/core/hmi/scene/rv-scene-storage';
import { emitSceneMutation, clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { openTransferSession } from '../src/core/project/rv-document-transfer';
import type { FolderBackend } from '../src/core/project/backends/folder-backend';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';
import { SceneStore } from '../src/core/hmi/scene/scene-store';

const enc = (s: string) => new TextEncoder().encode(s);
const SCENE = {
  id: 'doc_s', name: 'Line', createdAt: '2026-01-01T00:00:00.000Z', modifiedAt: '2026-01-01T00:00:00.000Z',
  schemaVersion: 3, base: { kind: 'empty' }, edits: { ops: [], settings: { catalogUrls: [], gridSizeMm: 500 } },
};
const PATH = 'scenes/doc_s.glb';

let server: InMemoryConnectServer;
let root: FakeDir;
let store: ProjectStore;

beforeEach(async () => {
  localStorage.clear();
  clearSceneMutationListeners();
  clearAllScenes();
  resetProjectStore();
  root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_cell', name: 'Cell',
    documents: [{ id: 'doc_s', name: 'Line', path: PATH, futureField: 'old' }],
  }, null, 2));
  root.seedDir('scenes').seedBytes('doc_s.glb', enc('body v1'));
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  _setConnectFolderClientForTests(clientFor(server));
  store = new ProjectStore();
  expect(await store.openConnectFolder('lpf_cell')).toBe(true);
  writeScene(SCENE as never);
});

afterEach(async () => {
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  clearSceneMutationListeners();
  localStorage.clear();
});

/** A's ordinary save: the body through the backend (its expectation), then the row through the writer. */
async function aSaves(body: string): Promise<unknown> {
  const backend = store.getBackend()!;
  const ops = connectFolderOf((backend as FolderBackend).directory)!.ops;
  ops.beginSave();
  try {
    const current = await backend.readDocument(PATH);
    try {
      await backend.writeDocument({ path: PATH, id: 'doc_s' }, enc(body), { expectedRevision: current!.revision });
    } catch (e) {
      return e;
    }
    emitSceneMutation({ type: 'upsert', id: 'doc_s' } as never);
    await backend.flush();
    return null;
  } finally { ops.finishSave(); }
}

const bodyOnDisk = async () => (await root.getDirectoryHandle('scenes')).readText('doc_s.glb');

describe('CONNECT save reporting and own writes', () => {
  it('a writer flush in the middle of SceneStore.save preserves partial-save reporting for a later failure', async () => {
    const backend = store.getBackend()!;
    const ops = connectFolderOf((backend as FolderBackend).directory)!.ops;
    const record = (await backend.readDocument(PATH))!;
    const backendSpy = vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend);
    const facade = {
      _refuseWhileReplacing: () => {}, _doc: { runExclusive: (run: () => unknown) => run() },
      _save: async () => {
        await backend.writeDocument(PATH, enc('committed before inner flush'), { expectedRevision: record.revision });
        emitSceneMutation({ type: 'upsert', id: 'doc_s' } as never);
        await backend.flush();
        server.injectOnce(403, 'FORBIDDEN', { method: 'PUT', route: '/files/project.json' });
        await store.applyManifestDelta(p => ({ ...p, name: 'Later change in the same save' }));
        return 'saved';
      },
    };
    try {
      const error = await SceneStore.prototype.save.call(facade as unknown as SceneStore).catch(e => e);
      expect(error).toMatchObject({ name: 'ConnectFolderError', code: 'FORBIDDEN' });
      expect(ops.saveFailure(error)).toMatch(/^Saved files, project list not updated: /);
      expect(await bodyOnDisk()).toBe('committed before inner flush');
      expect(ops.saveFailure(new Error('outside the save'))).toBeNull();
    } finally { backendSpy.mockRestore(); }
  });

  it('an own transfer manifest write is preserved by the next save', async () => {
    const backend = store.getBackend()!;
    const session = await openTransferSession({ target: {
      label: 'Cell', backend, dir: (backend as FolderBackend).directory, isActiveProject: true,
    } });
    try {
      await session.target!.writeDocument('extra.glb', enc('extra'), { expectedRevision: 'create' });
      await session.target!.updateManifestEntry(docs => [...docs, { id: 'extra', name: 'Extra', path: 'extra.glb' }]);
    } finally { await session.close(); }
    expect(await aSaves('after own transfer')).toBeNull();
    expect(store.getSnapshot().diskError).toBeNull();
    expect(JSON.parse((await root.readText('project.json'))!).documents.some((d: { id: string }) => d.id === 'extra')).toBe(true);
  });

  it('non-conflict manifest failure after PUT reports saved files and the actual reason', async () => {
    server.injectOnce(403, 'FORBIDDEN', { method: 'PUT', route: '/files/project.json' });
    expect(await aSaves('committed despite manifest error')).toBeNull();
    expect(await bodyOnDisk()).toBe('committed despite manifest error');
    expect(store.getSnapshot().diskError).toMatch(/^Saved files, project list not updated: /);
    expect(store.getSnapshot().diskError).not.toMatch(/not saved|Not saved to disk/i);
  });


});
