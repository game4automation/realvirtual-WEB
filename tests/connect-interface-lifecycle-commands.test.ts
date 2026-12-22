// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';
import { _resetConnectStore, addInterface, applyConnectConfigOps, connectToServer, setServerUrl, getConnectSnapshot } from '../src/core/hmi/connect-store';
import { _resetConnectFileSync, flushConnectFile, runConnectInterfaceCreate, syncConnectFileToContext, unlinkConnectFile } from '../src/core/hmi/connect-file-sync';
import { blockConnectDocumentValues, configureDocumentLease, connectDocumentContext, getConnectLease, setConnectLeaseTransport, setConnectWebDocument } from '../src/core/hmi/connect-document-lease';
import { getProjectStore, resetProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import type { RvProject } from '../src/core/project/rv-project-types';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';

import connectPanelShellSource from '../src/core/hmi/ConnectPanel.tsx?raw';
import { connectPanelAbsenceViolations } from './helpers/connect-panel-contract';

const connectPanelSourceFiles = {
  'src/core/hmi/ConnectPanel.tsx': connectPanelShellSource,
  ...import.meta.glob<string>('../src/core/hmi/connect/**/*.{ts,tsx}', { eager: true, query: '?raw', import: 'default' }),
};

const viewer = { modes: { activeMode: '' } } as unknown as import('../src/core/rv-viewer').RVViewer;
const iface = { id: 'mqtt-new', type: 'MQTT' as const, enabled: false, brokerUrl: 'mqtt://localhost' };
let gw: FakeGateway;
let manifest: RvProject;
let files: Map<string, Uint8Array>;
let writes: Array<{ path: string; expected: unknown }>;
let backend: ProjectBackend;

beforeEach(async () => {
  _resetConnectStore(); _resetConnectFileSync(); resetProjectStore(); setOpenDocumentBase(null);
  files = new Map(); writes = [];
  manifest = { id: 'p', name: 'Project', documents: [{ id: 'd', name: 'Display name', path: 'models/Line1.glb' }] } as RvProject;
  backend = { id: 'mem', kind: 'folder', writable: true,
    async readDocument(path: string) {
      return files.has(path) ? { bytes: files.get(path), revision: 'r1' } : null;
    },
    async writeDocument(path: string, bytes: Uint8Array, options: { expectedRevision: unknown }) {
      writes.push({ path, expected: options.expectedRevision });
      if (options.expectedRevision === 'create' && files.has(path)) throw Object.assign(new Error('exists'), { name: 'SceneRevisionConflictError' });
      files.set(path, bytes); return { revision: 'r1' };
    },
  } as unknown as ProjectBackend;
  const store = getProjectStore();
  vi.spyOn(store, 'getBackend').mockImplementation(() => backend);
  vi.spyOn(store, 'getSnapshot').mockImplementation(() => ({ project: manifest, documents: manifest.documents, writable: backend.writable } as ProjectSnapshot));
  vi.spyOn(store, 'applyManifestDelta').mockImplementation(async apply => { manifest = apply(manifest); return manifest; });
  gw = installFakeGateway({ documentLease: true });
  setServerUrl('http://gw.test:5100');
  await connectToServer();
  setConnectLeaseTransport(gw.leaseRequest);
  await syncConnectFileToContext({ projectId: 'p', docId: 'd', ref: null });
});
afterEach(() => { _resetConnectFileSync(); _resetConnectStore(); resetProjectStore(); vi.restoreAllMocks(); });


async function prepare() {
  await runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'project' });
  await flushConnectFile();
  setOpenDocumentBase({ kind: 'document', documentId: 'd', path: 'models/Line1.glb' } as Parameters<typeof setOpenDocumentBase>[0]);
  const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
  return registry;
}
const args = { document: 'd', interfaceId: iface.id };
describe('CONNECT interface lifecycle', () => {
  it('removes from gateway and file with the lease, without history or macro', async () => {
    const registry = await prepare();
    const d = registry.get('connect.interfaceRemove')!;
    expect(d.undoLabel).toBeUndefined(); expect(d.macro).not.toBe(true);
    expect(await registry.execute(d.id, args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { removed: true } });
    expect(gw.interfaces).toEqual([]);
    expect(JSON.parse(new TextDecoder().decode(files.get(manifest.documents![0].connectRef!))).Interfaces).toEqual([]);
    expect(gw.calls.find(c => c.method === 'DELETE')?.leaseId).toBe(getConnectLease().leaseId);
  });
  it.each([{ document: 'other', interfaceId: iface.id }, { document: 'd', interfaceId: 'missing' }, { interfaceId: 'missing' }, { document: '', interfaceId: iface.id }])('refuses identically for UI and MCP: %j', async invalid => {
    const registry = await prepare();
    const ui = await registry.execute('connect.interfaceRemove', invalid, { origin: 'ui', viewer });
    expect(await registry.execute('connect.interfaceRemove', invalid, { origin: 'mcp', viewer })).toEqual(ui);
    expect(ui.ok).toBe(false); expect(gw.calls.some(c => c.method === 'DELETE')).toBe(false);
  });
  it('deletes at the gateway with partial when storage is read-only', async () => {
    const registry = await prepare(); Object.assign(backend, { writable: false });
    const count = writes.length;
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'ui', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringMatching(/read.only/i) } });
    expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
  });
  it('deletes without file sync when no document is open', async () => {
    const registry = await prepare(); const count = writes.length; setOpenDocumentBase(null);
    expect(await registry.execute('connect.interfaceRemove', { interfaceId: iface.id }, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { removed: true } });
    expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
    expect(await flushConnectFile()).toEqual({ ok: true }); expect(writes).toHaveLength(count);
  });
  it('deletes without file sync when the open document is not linked', async () => {
    const registry = await prepare(); const count = writes.length; unlinkConnectFile();
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'ui', viewer })).toMatchObject({ ok: true, value: { removed: true } });
    expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
  });
  it('deletes host configuration without syncing a linked project file', async () => {
    const registry = await prepare(); const count = writes.length; configureDocumentLease(false);
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { removed: true } });
    expect(gw.interfaces).toEqual([]); expect(await flushConnectFile()).toEqual({ ok: true }); expect(writes).toHaveLength(count);
  });
  it.each(['document', 'project', 'backend', 'ref'])('does not sync a link belonging to a different %s', async different => {
    const registry = await prepare(); const count = writes.length;
    if (different === 'document') {
      manifest.documents![0].id = 'other';
      setOpenDocumentBase({ kind: 'document', documentId: 'other', path: 'models/Line1.glb' } as Parameters<typeof setOpenDocumentBase>[0]);
    } else if (different === 'project') manifest.id = 'other';
    else if (different === 'backend') backend = { ...backend };
    else manifest.documents![0].connectRef = 'other.connect.json';
    expect(await registry.execute('connect.interfaceRemove', { interfaceId: iface.id }, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { removed: true } });
    expect(gw.interfaces).toEqual([]); expect(await flushConnectFile()).toEqual({ ok: true }); expect(writes).toHaveLength(count);
  });
  it('refuses an explicit resolved document that is not open', async () => {
    const registry = await prepare(); setOpenDocumentBase(null);
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: false, reason: 'document must be the open document.' });
    expect(gw.calls.some(c => c.method === 'DELETE')).toBe(false);
  });
  it('lets CONNECT decide when WEB mutation or foreign-configuration gates refuse', async () => {
    const registry = await prepare();
    blockConnectDocumentValues(); setConnectWebDocument({ projectId: 'p', documentId: 'other' });
    expect((await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).ok).toBe(true);
    expect(gw.interfaces).toEqual([]);
  });
  it('deletes with partial when the file revision changed elsewhere', async () => {
    const registry = await prepare(); const count = writes.length;
    const read = backend.readDocument.bind(backend);
    vi.spyOn(backend, 'readDocument').mockImplementation(async (...a) => {
      const record = await read(...a); return record ? { ...record, revision: 'other' } : null;
    });
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringContaining('changed elsewhere') } });
    expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
  });
  it('deletes even when an earlier save blocked file writes', async () => {
    const registry = await prepare(); const count = writes.length;
    vi.spyOn(backend, 'writeDocument').mockRejectedValue(new Error('disk failed'));
    await addInterface({ ...iface, id: 'second' }, connectDocumentContext()); await flushConnectFile();
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringContaining('disk failed') } });
    expect(gw.interfaces.map(i => i.id)).toEqual(['second']); expect(writes).toHaveLength(count);
  });
  it('deletes after a foreign gateway revision and reports partial without overwriting the file', async () => {
    const registry = await prepare(); const count = writes.length; gw.bump();
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringContaining('changed elsewhere') } });
    expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
    expect(gw.calls.find(c => c.method === 'DELETE')?.ifMatch).toBeNull();
  });
  it.each([409, 500])('does not remove locally after HTTP %s', async status => {
    const registry = await prepare(); const original = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => init?.method === 'DELETE'
      ? Promise.resolve(new Response(JSON.stringify({ error: 'Removal refused' }), { status })) : original(input, init));
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: false, reason: 'Removal refused' });
    expect(getConnectSnapshot().interfaces).toHaveLength(1);
  });
  it.each(['disk failed', 'revision conflict'])('reports partial removal on save failure: %s', async reason => {
    const registry = await prepare(); vi.spyOn(backend, 'writeDocument').mockRejectedValue(new Error(reason));
    expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringContaining(reason) } });
    expect(gw.interfaces).toEqual([]);
  });
  it('restarts through the lease transport without saving or changing revisions', async () => {
    const registry = await prepare(); const original = vi.mocked(globalThis.fetch).getMockImplementation()!; const revision = gw.revision; const count = writes.length;
    let headers: Headers | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).endsWith('/restart')) { headers = new Headers(init?.headers); return Promise.resolve(Response.json({ workerStatus: 'starting' })); }
      return original(input, init);
    });
    expect(await registry.execute('connect.interfaceReconnect', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { message: 'Restart triggered', status: { workerStatus: 'starting' } } });
    expect(headers?.get('X-Connect-Lease')).toBe(getConnectLease().leaseId);
    expect(await flushConnectFile()).toEqual({ ok: true }); expect(writes).toHaveLength(count); expect(gw.revision).toBe(revision);
    const after = await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer });
    expect(after).toMatchObject({ ok: true, value: { removed: true } });
  });
  it.each([404, 409])('passes restart HTTP %s reasons through', async status => {
    const registry = await prepare(); vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'Worker unavailable' }), { status }));
    expect(await registry.execute('connect.interfaceReconnect', args, { origin: 'mcp', viewer })).toMatchObject({ ok: false, reason: 'Worker unavailable' });
  });
});

it('classifies restart as runtime while keeping interface edits as config writes', async () => {
  const { classifyConfigWrite } = await import('../src/core/hmi/connect-file-status');
  expect(classifyConfigWrite('/config/interfaces/i/restart', 'POST', undefined)).toBeNull();
  expect(classifyConfigWrite('/config/interfaces/i', 'DELETE', undefined)).toBe('config');
});
it('reports partial if the open document changes while saving', async () => {
  const registry = await prepare();
  const write = backend.writeDocument.bind(backend);
  vi.spyOn(backend, 'writeDocument').mockImplementation(async (...a) => {
    setOpenDocumentBase(null);
    return write(...a);
  });
  const result = await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer });
  expect(result).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved' } });
});
it('deletes at the gateway with partial when the configuration file is missing', async () => {
  const registry = await prepare(); files.clear();
  const count = writes.length;
  expect(await registry.execute('connect.interfaceRemove', args, { origin: 'mcp', viewer })).toMatchObject({ ok: true, value: { partial: 'gateway-removed, file-not-saved', reason: expect.stringContaining('no longer exists') } });
  expect(gw.interfaces).toEqual([]); expect(writes).toHaveLength(count);
});

it('routes the panel confirmation through the same registry command', async () => {
  const source = Object.values(connectPanelSourceFiles).join('\n');
  const handler = source.slice(source.indexOf('const handleRemoveInterface'), source.indexOf('const toggleExpand'));
  expect(handler).toContain("commandRegistry.execute('connect.interfaceRemove'");
  expect(handler).toContain('throw new Error(result.reason)');
  expect(handler).not.toMatch(/if\s*\(value\?\.partial\)\s*throw/);
  expect(handler).toContain("if (value?.partial) setVariableImportNotice({ severity: 'warning'");
  expect(handler).not.toContain('removeInterface(iface.id)');
  expect(connectPanelAbsenceViolations(connectPanelSourceFiles, 'directRemove')).toEqual([]);
});
