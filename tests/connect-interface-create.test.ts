// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';
import { _resetConnectStore, addInterface, applyConnectConfigOps, connectToServer, setServerUrl } from '../src/core/hmi/connect-store';
import { _resetConnectFileSync, flushConnectFile, runConnectInterfaceCreate, syncConnectFileToContext } from '../src/core/hmi/connect-file-sync';
import { getConnectLease, setConnectLeaseTransport } from '../src/core/hmi/connect-document-lease';
import { getProjectStore, resetProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import type { RvProject } from '../src/core/project/rv-project-types';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';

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

describe('connect.interfaceCreate', () => {
  it('requires a destination without any mutation; direct add cannot bypass it', async () => {
    const result = await runConnectInterfaceCreate({ document: 'd', interface: iface });
    expect(result).toMatchObject({ decision: 'destination-required', suggestedFile: 'models/Line1.connect.json', readOnly: false });
    expect(writes).toEqual([]);
    expect(gw.calls.filter(c => c.method !== 'GET')).toEqual([]);
    await expect(addInterface(iface)).rejects.toThrow('connect.interfaceCreate');
    await expect(applyConnectConfigOps([{ op: 'interface.add', interface: iface }])).rejects.toThrow('connect.interfaceCreate');
  });
  it('creates beside the actual GLB with create-CAS, retries collisions, then binds and writes back', async () => {
    files.set('models/Line1.connect.json', new Uint8Array());
    const result = await runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'project' });
    expect(result).toMatchObject({ created: true, interface: { id: iface.id } });
    expect(writes.slice(0, 2)).toEqual([{ path: 'models/Line1.connect.json', expected: 'create' }, { path: 'models/Line1-2.connect.json', expected: 'create' }]);
    expect(manifest.documents![0].connectRef).toBe('models/Line1-2.connect.json');
    expect(await flushConnectFile()).toEqual({ ok: true });
    const file = JSON.parse(new TextDecoder().decode(files.get('models/Line1-2.connect.json')));
    expect(file.Interfaces).toHaveLength(1);
    expect(gw.calls.find(c => c.method === 'POST')?.leaseId).toBe(getConnectLease().leaseId);
  });
  it('keeps the file and publishes no bind or interface when the manifest commit fails', async () => {
    vi.mocked(getProjectStore().applyManifestDelta).mockRejectedValue(new Error('disk failed'));
    await expect(runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'project' }))
      .rejects.toThrow('Configuration file created, but it could not be linked to the model: models/Line1.connect.json');
    expect(files.has('models/Line1.connect.json')).toBe(true);
    expect(manifest.documents![0].connectRef).toBeUndefined();
    expect(gw.interfaces).toEqual([]);
  });
  it('refuses project storage on read-only projects and permits an explicit gateway destination', async () => {
    Object.assign(backend, { writable: false });
    await expect(runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'project' })).rejects.toThrow('Project is read-only');
    await runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'gateway' });
    expect(writes).toEqual([]);
    expect(manifest.documents![0].connectRef).toBeUndefined();
    expect(gw.interfaces).toHaveLength(1);
  });
  it('discards a create after a project switch while the file write is pending', async () => {
    const write = backend.writeDocument.bind(backend);
    vi.spyOn(backend, 'writeDocument').mockImplementation(async (...args) => {
      const result = await write(...args);
      backend = { ...backend, id: 'other' };
      return result;
    });
    await expect(runConnectInterfaceCreate({ document: 'd', interface: iface, destination: 'project' })).rejects.toThrow('changed');
    expect(gw.interfaces).toEqual([]);
    expect(manifest.documents![0].connectRef).toBeUndefined();
  });
  it('asks before replacing another document’s gateway-only set and starts empty after consent', async () => {
    gw.webDocument = { projectId: 'other', documentId: 'old' };
    gw.interfaces = [{ ...iface, id: 'old', signals: [] }];
    const args = { document: 'd', interface: iface, destination: 'gateway' as const };
    expect(await runConnectInterfaceCreate(args)).toMatchObject({ decision: 'replace-required', readOnly: false, otherDocument: gw.webDocument });
    expect(gw.calls.filter(c => c.method !== 'GET')).toEqual([]);
    await runConnectInterfaceCreate({ ...args, replaceGatewayConfig: true });
    expect(gw.interfaces.map(i => i.id)).toEqual([iface.id]);
    expect(gw.configPuts()).toHaveLength(1);
  });
  it('UI and MCP registry dispatch return identical decisions', async () => {
    const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
    const args = { document: 'd', interface: iface };
    const ui = await registry.execute('connect.interfaceCreate', args, { origin: 'ui', viewer });
    const mcp = await registry.execute('connect.interfaceCreate', args, { origin: 'mcp', viewer });
    expect(ui).toEqual(mcp);
    expect(ui).toMatchObject({ ok: true, value: { decision: 'destination-required' } });
  });
  it('includes the read-only project state when replacement is required', async () => {
    Object.assign(backend, { writable: false });
    gw.webDocument = { projectId: 'other', documentId: 'old' };
    const args = { document: 'd', interface: iface, destination: 'gateway' as const };
    expect(await runConnectInterfaceCreate(args)).toMatchObject({ decision: 'replace-required', readOnly: true });
    expect(writes).toEqual([]);
    expect(gw.calls.filter(c => c.method !== 'GET')).toEqual([]);
  });
});
