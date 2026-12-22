// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — E13: a project opened through CONNECT's folder list is NOT integrated
 * with CONNECT automatically, at BOTH automatic paths:
 *
 *  1. no registration as the active document (`/project/active-document`, `_mayNotifyConnect`);
 *  2. no file sync (`connect-file-sync`): no `lease_activate`, no push of a bound configuration.
 *
 * A browser-folder project of the same CONNECT keeps both (F10).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { installConfigGateway, type FakeConfigGateway } from './helpers/connect-config-gateway';
import { connectToServer, getConnectSnapshot, _resetConnectStore } from '../src/core/hmi/connect-store';
import { _mayNotifyConnect, isConnectSourcedProjectOpen, isServiceDocumentOpen, connectAutoIntegrationSuppressed, installConnectActiveDocumentNotifier, setServiceDocumentCheck } from '../src/core/hmi/connect-state';
import { viewerService } from '../src/core/hmi/usage-gate';
import { installServiceStartTarget } from '../src/core/hmi/connect-service-target';
import { configureConnectWriteSeat, getConnectWriteSeat, resetConnectWriteSeat, setConnectSeatTransport, updateConnectWriteSeat, updateConnectWriteSeats } from '../src/core/hmi/connect-write-seat';
import { fetchStatus } from '../src/core/hmi/connect-config-ops';
import { claimServiceWriteSeat } from '../src/core/viewer-service';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { setActiveDocumentView } from '../src/core/editor/active-document-view';
import { syncConnectFileToContext } from '../src/core/hmi/connect-file-sync';
import {
  announceConnectDocument,
  configureDocumentLease,
  connectLeaseSocketClosed,
  connectLeaseSocketOpened,
  connectModelValuesAllowed,
  getConnectLease,
  resetConnectDocumentLease,
  setConnectLeaseTransport,
  type LeaseRequest,
  type LeaseTransport,
} from '../src/core/hmi/connect-document-lease';
import { getProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';

const PROJECT = (id: string) => JSON.stringify({
  schemaVersion: 2, id, name: id,
  documents: [
    { id: 'doc_x', path: 'x.glb', name: 'X', connectRef: 'connect/cell.connect.json' },
    { id: 'doc_y', path: 'y.glb', name: 'Y', connectRef: 'connect/cell.connect.json' },
  ],
});

function folder(name: string, id: string): FakeDir {
  const root = new FakeDir(name);
  root.seedText('project.json', PROJECT(id));
  root.seedBytes('x.glb', new TextEncoder().encode('glb'));
  root.seedBytes('y.glb', new TextEncoder().encode('glb'));
  root.seedDir('connect').seedText('cell.connect.json', '{}');
  return root;
}

let gw: FakeConfigGateway;
let leaseRequests: string[];
let socket: LeaseTransport;
let activations: LeaseRequest[];

beforeEach(async () => {
  localStorage.clear();
  _resetConnectStore();
  vi.restoreAllMocks();
  gw = installConfigGateway();
  await connectToServer();
  expect(getConnectSnapshot().state).toBe('connected');
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'prj_cell', name: 'Cell', root: folder('Cell', 'prj_cell') });
  _setConnectFolderClientForTests(clientFor(server));
  leaseRequests = [];
  configureDocumentLease(true);
  activations = [];
  socket = async request => {
    leaseRequests.push(request.type);
    if (request.type === 'lease_activate') activations.push(request);
    return { type: 'lease_result' as const, requestId: 't', ok: true,
      ...(request.type === 'lease_activate' ? { leaseId: 'lease-1', webDocument: request } : {}) };
  };
  setConnectLeaseTransport(socket);
});

afterEach(async () => {
  viewerService.sessionId = '';
  viewerService.project = '';
  setServiceDocumentCheck(null);
  resetConnectWriteSeat();
  setOpenDocumentBase(null);
  window.history.replaceState(null, '', '/');
  await getProjectStore().closeProject();
  _setConnectFolderClientForTests(null);
  resetConnectDocumentLease();
  _resetConnectStore();
  localStorage.clear();
});

describe('E13 — no automatic CONNECT integration for a CONNECT-folder project', () => {
  it('the socket leases only the open folder document without pushing configuration or registering it', async () => {
    setConnectLeaseTransport(null);
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      vi.mocked(globalThis.fetch).mockClear();
      setOpenDocumentBase(documentBase('doc_x', 'X', 'x.glb'));
      setActiveDocumentView(null);
      expect(activations).toEqual([]);
      connectLeaseSocketOpened(socket);
      await vi.waitFor(() => expect(getConnectLease().leaseId).toBe('lease-1'));
      setActiveDocumentView(null);
      getProjectStore().notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(activations).toEqual([{ type: 'lease_activate', projectId: 'prj_cell', documentId: 'doc_x' }]);
      expect(vi.mocked(globalThis.fetch).mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toEqual([]);
      expect(gw.calls['/project/active-document'] ?? 0).toBe(0);
    } finally { uninstall(); }
  });

  it('registration as the active document is off for the CONNECT source, on for a browser folder', async () => {
    configureDocumentLease(false);
    await getProjectStore().openProjectFolder(asDirHandle(folder('Browser', 'prj_browser')), { skipPermissionRequest: true });
    expect(isConnectSourcedProjectOpen()).toBe(false);
    expect(_mayNotifyConnect()).toBe(true);

    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    expect(isConnectSourcedProjectOpen()).toBe(true);
    expect(_mayNotifyConnect()).toBe(false);

    // A config-bearing save announces itself; nothing reaches /project/active-document.
    const before = gw.calls['/project/active-document'] ?? 0;
    getProjectStore().notifyProjectChanged();
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(gw.calls['/project/active-document'] ?? 0).toBe(before);
  });

  it('file sync of a document with connectRef: no lease_activate and no configuration push', async () => {
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    const configCalls = () => Object.entries(gw.calls).filter(([p]) => p.startsWith('/config') || p.startsWith('/profile')).reduce((n, [, c]) => n + c, 0);
    const before = configCalls();
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    // ... and again after a reconnect-style re-sync.
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).not.toContain('lease_activate');
    expect(configCalls()).toBe(before);
  });

  it('a browser-folder project of the same CONNECT still activates its lease (F10)', async () => {
    await getProjectStore().openProjectFolder(asDirHandle(folder('Browser', 'prj_browser')), { skipPermissionRequest: true });
    await syncConnectFileToContext({ projectId: 'prj_browser', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).toContain('lease_activate');
  });
});

describe('M8 — a sync in flight does not cross a source switch', () => {
  it('browser-project sync pending, a CONNECT folder with the same ids opens: no config load or push follows', async () => {
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_same', projectId: 'prj_same', name: 'Same', root: folder('Same', 'prj_same') });
    _setConnectFolderClientForTests(clientFor(server));
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    leaseRequests = [];
    setConnectLeaseTransport(async (request: LeaseRequest) => {
      leaseRequests.push(request.type);
      if (request.type === 'lease_activate') await held;
      return { type: 'lease_result' as const, requestId: 't', ok: true,
        ...(request.type === 'lease_activate' ? { leaseId: 'lease-held', webDocument: request } : {}) };
    });
    await getProjectStore().openProjectFolder(asDirHandle(folder('Browser', 'prj_same')), { skipPermissionRequest: true });

    // A configuration PUSH is a writing request to CONNECT's configuration routes.
    const pushes = () => vi.mocked(globalThis.fetch).mock.calls.filter(([input, init]) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url).pathname;
      return (init?.method ?? 'GET').toUpperCase() !== 'GET' && (path.startsWith('/config') || path.startsWith('/profile'));
    }).length;
    const sync = syncConnectFileToContext({ projectId: 'prj_same', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    await vi.waitFor(() => expect(leaseRequests).toContain('lease_activate'));
    // The CONNECT folder is fully adopted WHILE the browser project's sync is still held (rework 2):
    // only then is the held sync released, so it resumes into the switched source.
    expect(await getProjectStore().openConnectFolder('lpf_same')).toBe(true);
    expect(isConnectSourcedProjectOpen()).toBe(true);
    const pushesBefore = pushes();
    server.log.length = 0;
    release();
    await sync;

    // No configuration load (nothing of the CONNECT folder's configuration is read) and no push
    // (no writing configuration request reaches CONNECT); the only lease activation is the browser
    // project's own, from before the switch.
    expect(server.requests('GET', '/lpf_same/files/connect/cell.connect.json')).toEqual([]);
    expect(pushes()).toBe(pushesBefore);
    expect(leaseRequests.filter(t => t === 'lease_activate')).toHaveLength(1);
  });
});

/**
 * plan-2687 F2/E1: the attested headless service tab (`viewerService.sessionId`) is exempt from E13 for
 * the document it was started with, in both modes. Every other tab keeps E13 unchanged.
 */
describe('plan-2687 — the headless service tab activates its document', () => {
  /** The attested start: launch URL `?project=<project>[&doc=<doc>]`, captured once (fix round 1, finding 5). */
  async function openServiceDocument(session: string, doc: string | null = 'doc_x', project = 'prj_cell'): Promise<void> {
    window.history.replaceState(null, '', `/?project=${project}${doc ? `&doc=${doc}` : ''}`);
    viewerService.sessionId = session;
    viewerService.project = project;
    installServiceStartTarget(doc); // what attestViewerService does with the launch URL
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    setOpenDocumentBase(documentBase('doc_x', 'X', 'x.glb'));
  }

  /** What `SceneStore.openDocument()` does on a document switch: it rewrites the URL to the new document. */
  function switchToDocumentY(): void {
    window.history.replaceState(null, '', '/?project=prj_cell&doc=doc_y');
    setOpenDocumentBase(documentBase('doc_y', 'Y', 'y.glb'));
  }

  it('lease mode: lease_activate goes out with {projectId, documentId}', async () => {
    await openServiceDocument('attested-session');
    expect(isConnectSourcedProjectOpen()).toBe(true);
    expect(isServiceDocumentOpen()).toBe(true);
    expect(connectAutoIntegrationSuppressed()).toBe(false);
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(activations).toEqual([expect.objectContaining({ type: 'lease_activate', projectId: 'prj_cell', documentId: 'doc_x' })]);
  });

  it('project-scoped: the open document reaches POST /project/active-document', async () => {
    configureDocumentLease(true, true);
    updateConnectWriteSeats(undefined); // /status answered without seats: the gateway has none (fix 2/2)
    await openServiceDocument('attested-session');
    expect(_mayNotifyConnect()).toBe(true);
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      const before = gw.calls['/project/active-document'] ?? 0;
      getProjectStore().notifyProjectChanged();
      await vi.waitFor(() => expect(gw.calls['/project/active-document'] ?? 0).toBeGreaterThan(before), { timeout: 2000 });
    } finally { uninstall(); }
  });

  it('a normal tab keeps E13 even with the same ?doc open', async () => {
    window.history.replaceState(null, '', '/?project=prj_cell&doc=doc_x');
    expect(await getProjectStore().openConnectFolder('lpf_cell')).toBe(true);
    setOpenDocumentBase(documentBase('doc_x', 'X', 'x.glb'));
    expect(isServiceDocumentOpen()).toBe(false);
    expect(connectAutoIntegrationSuppressed()).toBe(true);
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).not.toContain('lease_activate');
    configureDocumentLease(false);
    expect(_mayNotifyConnect()).toBe(false);
  });

  it('the service tab with another document open than ?doc stays under E13', async () => {
    await openServiceDocument('attested-session', 'doc_other');
    expect(isServiceDocumentOpen()).toBe(false);
    expect(connectAutoIntegrationSuppressed()).toBe(true);
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).not.toContain('lease_activate');
  });

  it('fix 1/5: a document switch after the start never activates the new document, although the URL names it', async () => {
    await openServiceDocument('attested-session');
    expect(isServiceDocumentOpen()).toBe(true);
    switchToDocumentY();
    expect(isServiceDocumentOpen()).toBe(false);
    expect(connectAutoIntegrationSuppressed()).toBe(true);
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_y', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).not.toContain('lease_activate');
  });

  it('fix 1/5: the attested tab keeps its start lease across a switch and never leases doc_y', async () => {
    await openServiceDocument('attested-session');
    expect(isServiceDocumentOpen()).toBe(true);
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      connectLeaseSocketOpened(socket);
      await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
      switchToDocumentY();
      setActiveDocumentView(null);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(leaseRequests).toEqual(['lease_activate']);
      expect(getConnectLease()).toMatchObject({ leaseId: 'lease-1', document: { documentId: 'doc_x' } });
      announceConnectDocument(null);
      expect(connectModelValuesAllowed()).toBe(false);

      window.history.replaceState(null, '', '/?project=prj_cell&doc=doc_x');
      setOpenDocumentBase(documentBase('doc_x', 'X', 'x.glb'));
      setActiveDocumentView(null);
      await vi.waitFor(() => expect(connectModelValuesAllowed()).toBe(true));
      expect(leaseRequests).toEqual(['lease_activate']);
      expect(activations).toEqual([{ type: 'lease_activate', projectId: 'prj_cell', documentId: 'doc_x' }]);

      switchToDocumentY();
      setActiveDocumentView(null);
      connectLeaseSocketClosed(socket);
      connectLeaseSocketOpened(socket);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(activations).not.toContainEqual(expect.objectContaining({ documentId: 'doc_y' }));
    } finally { uninstall(); }
  });

  it('fix 1/5: without ?doc only the start project counts, and only the document opened first', async () => {
    await openServiceDocument('session-other-project', null, 'prj_other');
    expect(isServiceDocumentOpen()).toBe(false);
    expect(connectAutoIntegrationSuppressed()).toBe(true);
    await syncConnectFileToContext({ projectId: 'prj_cell', docId: 'doc_x', ref: 'connect/cell.connect.json' });
    expect(leaseRequests).not.toContain('lease_activate');

    await getProjectStore().closeProject();
    await openServiceDocument('session-start-project', null);
    expect(isServiceDocumentOpen()).toBe(true);
    switchToDocumentY();
    expect(isServiceDocumentOpen()).toBe(false);
  });

  it('fix 1/6: project-scoped, a foreign seat keeps the service tab silent; after winning the seat exactly one POST', async () => {
    configureDocumentLease(true, true);
    configureConnectWriteSeat();
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: false, holder: 'other-tab', generation: 1 });
    await openServiceDocument('attested-session');
    expect(connectAutoIntegrationSuppressed()).toBe(false);
    expect(_mayNotifyConnect()).toBe(false);
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      const before = gw.calls['/project/active-document'] ?? 0;
      getProjectStore().notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before);
      // No POST means no profile switch either: CONNECT switches only on that request.
      expect(Object.keys(gw.calls).filter(path => path.includes('/profiles/'))).toEqual([]);

      // The seat becomes free; the service tab claims it and reports its document once.
      updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 0, mine: false, generation: 2 });
      setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result' as const, requestId: 't', ok: true, generation: 3 }));
      await claimServiceWriteSeat();
      await vi.waitFor(() => expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1), { timeout: 2000 });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1);
    } finally { uninstall(); }
  });

  it('fix 2/2: seat state still unknown, then a delayed WebSocket and /status answer with a foreign seat: no POST', async () => {
    configureDocumentLease(true, true);
    await openServiceDocument('attested-session');
    // Neither the write_seat_capability nor a /status answer has been evaluated yet: unknown, not "no seats".
    expect(getConnectWriteSeat().supported).toBe(false);
    expect(_mayNotifyConnect()).toBe(false);
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      const before = gw.calls['/project/active-document'] ?? 0;
      getProjectStore().notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 300));
      // The delayed answers: the socket announces seats, both name another holder.
      configureConnectWriteSeat();
      updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: false, holder: 'other-tab', generation: 1 });
      updateConnectWriteSeats({ max: 1, used: 1, generation: 1, holders: [{ id: 'other-tab', kind: 'session', since: 'now' }] });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before);
      expect(Object.keys(gw.calls).filter(path => path.includes('/profiles/'))).toEqual([]);
    } finally { uninstall(); }
  });

  it('fix 2/2: a gateway without seats (status without writeSeats) opens the gate and reports once', async () => {
    configureDocumentLease(true, true);
    await openServiceDocument('attested-session');
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      const before = gw.calls['/project/active-document'] ?? 0;
      getProjectStore().notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before);
      await fetchStatus(); // the fake gateway's /status carries no writeSeats
      expect(getConnectWriteSeat().unsupported).toBe(true);
      await vi.waitFor(() => expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1), { timeout: 2000 });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1);
    } finally { uninstall(); }
  });

  it('fix 2/3: the seat won implicitly at the first init_values/data write reports the document exactly once', async () => {
    configureDocumentLease(true, true);
    configureConnectWriteSeat();
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 0, mine: false, generation: 1 });
    await openServiceDocument('attested-session');
    const uninstall = installConnectActiveDocumentNotifier();
    try {
      const before = gw.calls['/project/active-document'] ?? 0;
      getProjectStore().notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before);
      // CONNECT's EnsureSeat gave the seat to this socket at its first write; it says so with write_seat.
      updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: true, generation: 2 });
      await vi.waitFor(() => expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1), { timeout: 2000 });
      // Repeats of the same seat state and a flap inside the same generation stay deduplicated.
      updateConnectWriteSeats({ max: 1, used: 1, generation: 2, holders: [{ id: 'svc', kind: 'session', since: 'now' }] });
      updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: false, holder: 'x', generation: 2 });
      updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: true, generation: 2 });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(gw.calls['/project/active-document'] ?? 0).toBe(before + 1);
    } finally { uninstall(); }
  });
});
