// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 rework 1 — M6 (incomplete tree is a named failure), M7 (a revision belongs to the bytes
 * read), m10 (macro save over CONNECT is a deliberate overwrite), m11 (`putHandle` refuses a shim),
 * plus the in-memory server's own fidelity (416, commit-time recheck).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor, connectHandleFor } from './helpers/in-memory-connect-server';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { putHandle } from '../src/core/engine/rv-local-filesystem';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';

const enc = (s: string) => new TextEncoder().encode(s);

function served() {
  const root = new FakeDir('Cell');
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_cell', name: 'Cell', documents: [{ id: 'doc_a', path: 'models/a.glb', name: 'A' }],
  }));
  const models = root.seedDir('models');
  models.seedBytes('a.glb', enc('v1-aaaa'));
  models.seedBytes('b.glb', enc('bbb'));
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root });
  return { root, models, server };
}

let store: ProjectStore;
beforeEach(() => { localStorage.clear(); resetProjectStore(); store = new ProjectStore(); });
afterEach(async () => { await store.closeProject(); _setConnectFolderClientForTests(null); localStorage.clear(); });

describe('M6: an incomplete tree is never an empty project', () => {
  it.each(['capped', 'enumeration fails'] as const)('%s: the project does not open, the reason is named, nothing is written', async (mode) => {
    const { server } = served();
    if (mode === 'capped') server.treeCap = 2; else server.treeEnumerationFails = true;
    _setConnectFolderClientForTests(clientFor(server));
    expect(await store.openConnectFolder('lpf_cell')).toBe(false);
    expect(store.getSnapshot().warnings.join(' ')).toMatch(/listed this project folder only partly/);
    expect(store.getProject()).toBeNull();
    expect(server.log.filter(e => e.method !== 'GET' && e.method !== 'HEAD')).toEqual([]);
  });

  it('listDocuments and statDocuments reject with TREE_INCOMPLETE instead of answering []', async () => {
    const { server } = served();
    server.treeCap = 2;
    const backend = new FolderBackend(connectHandleFor(server, 'lpf_cell'), { writable: false });
    await expect(backend.listDocuments()).rejects.toMatchObject({ code: 'TREE_INCOMPLETE' });
    await expect(backend.statDocuments()).rejects.toMatchObject({ code: 'TREE_INCOMPLETE' });
  });
});

describe('M7: the revision of a read belongs to the bytes read', () => {
  it('a foreign save of the same size between two reads gives the new bytes WITH their own hash', async () => {
    const { models, server } = served();
    const backend = new FolderBackend(connectHandleFor(server, 'lpf_cell'), { writable: false });
    const first = await backend.readDocument('models/a.glb');
    expect(first!.revision).toBe(await revisionOfBytes(enc('v1-aaaa')));
    models.seedBytes('a.glb', enc('v2-bbbb'));            // same size, inside the tree cache window
    const second = await backend.readDocument('models/a.glb');
    expect(new TextDecoder().decode(second!.bytes)).toBe('v2-bbbb');
    expect(second!.revision).toBe(await revisionOfBytes(enc('v2-bbbb')));
  });
});

describe('m11: putHandle refuses a CONNECT handle before opening IndexedDB', () => {
  it('names the refusal and stores nothing', async () => {
    const { server } = served();
    const openSpy = vi.spyOn(indexedDB, 'open');
    await expect(putHandle(connectHandleFor(server, 'lpf_cell'), 'projectfolder:prj_cell'))
      .rejects.toMatchObject({ name: 'DataCloneError' });
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });
});

describe('m10: macro save over CONNECT writes as a deliberate overwrite', () => {
  it('web_macro_save sends X-RV-Overwrite: any', async () => {
    const { root, server } = served();
    const dir = connectHandleFor(server, 'lpf_cell');
    const { McpMacroTools } = await import('../src/plugins/mcp-bridge/rv-mcp-macro-tools');
    const projectStore = (await import('../src/core/project/project-store')).getProjectStore();
    const backendSpy = vi.spyOn(projectStore, 'getBackend').mockReturnValue({ writable: true, directory: dir } as never);
    const tools = new McpMacroTools(() => undefined);
    (tools as unknown as { _book: () => unknown })._book = () => ({
      doc: {}, name: 'doc', book: { macros: new Map([['m1', { name: 'm1', steps: [] }]]) },
    });
    try {
      const answer = JSON.parse(await tools.webMacroSave('m1'));
      expect(answer.written).toBe('macros/m1.macro.json');
      expect(server.requests('PUT', '/lpf_cell/files/macros/m1.macro.json').map(r => r.expectation)).toEqual(['any']);
      expect(await (await root.getDirectoryHandle('macros')).readText('m1.macro.json')).toContain('"m1"');
    } finally {
      backendSpy.mockRestore();
    }
  });
});

describe('in-memory server fidelity', () => {
  it('an unsatisfiable Range is 416', async () => {
    const { server } = served();
    await expect(clientFor(server).read('lpf_cell', 'models/b.glb', { start: 10, end: 20 })).rejects.toMatchObject({ status: 416 });
  });

});
