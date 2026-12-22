// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5): the CONNECT handle shim, member by member, against the in-memory server
 * that models CONNECT's routes as built (E22–E24).
 */

import { describe, expect, it } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor, connectHandleFor } from './helpers/in-memory-connect-server';
import { ConnectFolderClient } from '../src/core/project/connect/connect-folder-client';
import { ConnectFolderError } from '../src/core/project/connect/connect-folder-errors';
import { CONNECT_FOLDER, createConnectDirectoryHandle } from '../src/core/project/connect/connect-directory-handle';
import type { ConnectFolderCapability } from '../src/core/project/connect/connect-folder-types';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';

function setup() {
  const root = new FakeDir('Workcell');
  root.seedText('project.json', '{"id":"prj_w","name":"Workcell"}');
  const models = root.seedDir('models');
  models.seedBytes('cell.glb', new Uint8Array(4096).fill(7));
  root.seedDir('empty');
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_1', projectId: 'prj_w', name: 'Workcell', root });
  const dir = connectHandleFor(server, 'lpf_1');
  const cap = (dir as unknown as { [CONNECT_FOLDER]: ConnectFolderCapability })[CONNECT_FOLDER];
  return { root, models, server, dir, cap };
}

async function names(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const out: string[] = [];
  for await (const [name] of dir.entries()) out.push(name);
  return out;
}

describe('ConnectDirectoryHandle — reading and listing', () => {
  it('lists children from one tree answer', async () => {
    const { dir, server } = setup();
    expect(await names(dir)).toEqual(['empty', 'models', 'project.json']);
    const models = await dir.getDirectoryHandle('models');
    expect(await names(models)).toEqual(['cell.glb']);
    expect(server.requests('GET', '/lpf_1/tree')).toHaveLength(1);
  });

  it('getFile() answers size and time without downloading content; text() downloads it', async () => {
    const { dir, server } = setup();
    const file = await (await (await dir.getDirectoryHandle('models')).getFileHandle('cell.glb')).getFile();
    expect(file.size).toBe(4096);
    expect(Number.isFinite(file.lastModified)).toBe(true);
    expect(server.contentBytesRead).toBe(0);
    const text = await (await dir.getFileHandle('project.json')).getFile().then(f => f.text());
    expect(JSON.parse(text).id).toBe('prj_w');
  });

  it('slice() reads exactly its Range', async () => {
    const { dir, server } = setup();
    const file = await (await (await dir.getDirectoryHandle('models')).getFileHandle('cell.glb')).getFile();
    const head = await file.slice(0, 20).arrayBuffer();
    expect(head.byteLength).toBe(20);
    expect(server.contentBytesRead).toBe(20);
  });

  it('a missing entry is NotFoundError; a wrong kind is TypeMismatchError', async () => {
    const { dir } = setup();
    await expect(dir.getFileHandle('nope.glb')).rejects.toMatchObject({ name: 'NotFoundError' });
    await expect(dir.getDirectoryHandle('project.json')).rejects.toMatchObject({ name: 'TypeMismatchError' });
    await expect(dir.getFileHandle('models')).rejects.toMatchObject({ name: 'TypeMismatchError' });
  });

  it('permission questions answer granted; isSameEntry compares folder id and path', async () => {
    const { dir, server } = setup();
    expect(await dir.queryPermission({ mode: 'readwrite' })).toBe('granted');
    expect(await dir.requestPermission({ mode: 'readwrite' })).toBe('granted');
    const again = connectHandleFor(server, 'lpf_1');
    expect(await dir.isSameEntry(again)).toBe(true);
    expect(await dir.isSameEntry(await dir.getDirectoryHandle('models'))).toBe(false);
    const other = new FakeDir('Other');
    server.addFolder({ id: 'lpf_2', projectId: 'prj_w', name: 'Other', root: other });
    expect(await dir.isSameEntry(connectHandleFor(server, 'lpf_2'))).toBe(false);
  });

  it('an incomplete tree refuses a listing with TREE_INCOMPLETE (truncated and cut off)', async () => {
    const { dir, server } = setup();
    server.treeCap = 2;
    await expect(names(dir)).rejects.toMatchObject({ name: 'ConnectFolderError', code: 'TREE_INCOMPLETE' });
    const fresh = connectHandleFor(server, 'lpf_1');
    server.treeCap = null;
    server.treeCutOff = true;
    await expect(names(fresh)).rejects.toMatchObject({ code: 'TREE_INCOMPLETE' });
  });
});

describe('ConnectDirectoryHandle — writing through the capability', () => {
  it('each expectation reaches the server as its header', async () => {
    const { cap, server, root } = setup();
    await cap.write('new.json', new Blob(['{}']), { kind: 'create' });
    await cap.write('new.json', new Blob(['{"a":2}']), { kind: 'any' });
    expect(server.requests('PUT').map(r => r.expectation)).toEqual(['create', 'any']);
    expect(await root.readText('new.json')).toBe('{"a":2}');
  });

  it('the returned revision is the SHA-256 of the written bytes', async () => {
    const { cap } = setup();
    const bytes = new TextEncoder().encode('hello');
    const { revision } = await cap.write('x.txt', new Blob([bytes]), { kind: 'create' });
    expect(revision).toBe(await revisionOfBytes(bytes));
  });

  it('create on an existing file is PRECONDITION_FAILED', async () => {
    const { cap } = setup();
    await expect(cap.write('project.json', new Blob(['x']), { kind: 'create' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('no expectation is refused before anything goes on the wire', async () => {
    const { cap, server } = setup();
    await expect(cap.write('a.txt', new Blob(['x']), undefined)).rejects.toMatchObject({ name: 'ExpectationRequiredError' });
    await expect(cap.remove('project.json', undefined)).rejects.toMatchObject({ name: 'ExpectationRequiredError' });
    expect(server.requests('PUT')).toHaveLength(0);
    expect(server.requests('DELETE')).toHaveLength(0);
  });

  it('getFileHandle({create}) creates nothing; createWritable() refuses', async () => {
    const { dir, root } = setup();
    const handle = await dir.getFileHandle('later.txt', { create: true });
    expect(root.has('later.txt')).toBe(false);
    await expect((handle as unknown as { createWritable(): Promise<unknown> }).createWritable())
      .rejects.toMatchObject({ name: 'ExpectationRequiredError' });
  });

  it('getDirectoryHandle({create}) makes the directory on the server', async () => {
    const { dir, root } = setup();
    await dir.getDirectoryHandle('scripts', { create: true });
    expect(root.has('scripts')).toBe(true);
  });

  it('a write is seen by the next listing (own mutations drop the cached tree)', async () => {
    const { dir, cap } = setup();
    expect(await names(dir)).not.toContain('fresh.json');
    await cap.write('fresh.json', new Blob(['{}']), { kind: 'create' });
    expect(await names(dir)).toContain('fresh.json');
  });

  it('remove() deliberately deletes, and an absent file is already done', async () => {
    const { cap, root } = setup();
    await cap.remove('project.json', { kind: 'any' });
    expect(root.has('project.json')).toBe(false);
    await cap.remove('project.json', { kind: 'any' });
  });

  it('removeEntry: a file needs the capability, a recursive delete is refused, an empty dir goes', async () => {
    const { dir, root } = setup();
    await expect(dir.removeEntry('project.json')).rejects.toMatchObject({ name: 'ExpectationRequiredError' });
    await expect(dir.removeEntry('models', { recursive: true })).rejects.toMatchObject({ name: 'ConnectRawWriteRefusedError' });
    await expect(dir.removeEntry('models')).rejects.toMatchObject({ name: 'InvalidModificationError' });
    await dir.removeEntry('empty');
    expect(root.has('empty')).toBe(false);
    expect(root.has('models')).toBe(true);
  });
});

describe('ConnectFolderClient — named errors and retries', () => {
  it('LOCKED is retried and then succeeds', async () => {
    const { cap, server } = setup();
    server.injectOnce(423, 'LOCKED', { retryAfter: '1', method: 'PUT' });
    await cap.write('a.txt', new Blob(['x']), { kind: 'create' });
    expect(server.requests('PUT').map(r => r.status)).toEqual([423, 200]);
  });

  it('LOCKED past the retry budget is a named error', async () => {
    const { server } = setup();
    for (let i = 0; i < 3; i++) server.injectOnce(423, 'LOCKED', { retryAfter: '1' });
    const client = clientFor(server, { maxRetries: 2 });
    await expect(client.tree('lpf_1')).rejects.toMatchObject({ code: 'LOCKED', status: 423 });
    expect((await client.tree('lpf_1').catch(e => e))).not.toBeInstanceOf(ConnectFolderError);
  });

  it('BUSY is retried like LOCKED, waiting Retry-After', async () => {
    const { server } = setup();
    server.injectOnce(503, 'BUSY', { retryAfter: '2' });
    const waits: number[] = [];
    const client = new ConnectFolderClient({ pageOrigin: server.pageOrigin, fetch: server.fetchFor(), sleep: async ms => { waits.push(ms); } });
    await client.tree('lpf_1');
    expect(waits).toEqual([2000]);
  });

  it.each([
    [403, 'LICENSE_REQUIRED'],
    [409, 'MANAGED_BY_CONNECT'],
    [400, 'INVALID_EXPECTATION'],
    [404, 'NOT_FOUND'],
    [404, 'UNSUPPORTED'],
  ])('%i %s maps to its named error', async (status, code) => {
    const { server } = setup();
    server.injectOnce(status, code);
    const error = await clientFor(server).tree('lpf_1').catch(e => e);
    expect(error).toBeInstanceOf(ConnectFolderError);
    expect(error.code).toBe(code);
    expect(error.message.length).toBeGreaterThan(10);
  });

  it('every request carries X-RV-Page-Origin; a page on another origin is refused', async () => {
    const { server } = setup();
    const foreign = clientFor(server, { origin: 'http://localhost:5100' });
    await expect(foreign.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await clientFor(server).list()).map(r => r.id)).toEqual(['lpf_1']);
  });

  it('a write without Origin (not a browser) is refused by the server', async () => {
    const { server } = setup();
    const noOrigin = new ConnectFolderClient({
      pageOrigin: server.pageOrigin,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => server.handle(String(input), { ...init, method: init?.method ?? 'GET' })) as typeof fetch,
      sleep: async () => {},
    });
    await expect(noOrigin.write('lpf_1', 'a.txt', new Blob(['x']), { kind: 'create' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('an unreachable CONNECT is OFFLINE', async () => {
    const { server } = setup();
    server.online = false;
    await expect(clientFor(server).list()).rejects.toMatchObject({ code: 'OFFLINE' });
  });

  it('the shim handle is built from a client and a folder id', async () => {
    const { server } = setup();
    const dir = createConnectDirectoryHandle(clientFor(server), 'lpf_1', 'Workcell');
    expect(dir.name).toBe('Workcell');
    expect(dir.kind).toBe('directory');
  });
});
