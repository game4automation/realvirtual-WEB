// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../src/interfaces/base-industrial-interface';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureDocumentLease, connectModelValuesAllowed, connectModelValuesReadable, resetConnectDocumentLease,
  setConnectLeaseTransport, setConnectWebDocument, transitionConnectDocument, retryConnectDocumentLease,
  revokeConnectDocumentLease, adoptConnectDocumentLease, subscribeConnectLease } from '../src/core/hmi/connect-document-lease';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { Object3D, Scene } from 'three';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { getConnectWriteSeat, requestWriteSeatTakeover, resetConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { getConnectLease } from '../src/core/hmi/connect-document-lease';
import { connectAutoIntegrationSuppressed, installConnectActiveDocumentNotifier } from '../src/core/hmi/connect-state';
import { getProjectStore } from '../src/core/project/project-store';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { setActiveDocumentView } from '../src/core/editor/active-document-view';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';

// Keep cold CONNECT module loading outside the replay/reconnect test's timeout.
beforeAll(async () => {
  await import('../src/core/hmi/connect-config-ops');
  await import('../src/core/hmi/connect-signal-ops');
  await import('../src/core/hmi/connect-file-sync');
}, 30_000);

class ReaderInterface extends WebSocketRealtimeInterface {
  readonly messages: TransportInboundMessage[] = [];
  answerLease?: (requestId: string) => void;
  writeInput(): void { this.sendSignals({ Input: 99 }); }
  deliver: (message: TransportOutboundMessage) => void = () => {};
  protected override createPort() {
    return {
      onMessage: (callback: typeof this.deliver) => { this.deliver = callback; },
      terminate: () => {},
      postMessage: (message: TransportInboundMessage) => {
        this.messages.push(message);
        if (message.type === 'connect') this.deliver({ type: 'open' });
        if (message.type === 'lease_request' && message.request.type === 'lease_activate') {
          this.answerLease?.(message.request.requestId!);
        }
        if (message.type === 'lease_request' && message.request.type === 'lease_release') {
          this.deliver({ type: 'lease_result', requestId: message.request.requestId!, ok: true });
        }
        if (message.type === 'discover') this.deliver({ type: 'import_answer',
          signals: { Input: 7, Output: true, Unset: 0 },
          signalTypes: { Input: 'PLCInputFloat', Output: 'PLCOutputBool', Unset: 'PLCInputFloat' }, uninitialized: ['Unset'] });
      },
    };
  }
}

const document = { projectId: 'p', documentId: 'd' };
beforeEach(() => { vi.useFakeTimers(); configureDocumentLease(true); });
afterEach(() => { resetConnectDocumentLease(); resetConnectWriteSeat(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('CONNECT document read admission', () => {
  describe('E13 CONNECT-folder deep link', () => {
    const settings = { wsPath: '/ws', wsAddress: 'localhost', wsPort: 15690 } as InterfaceSettings;
    let gateway: FakeGateway;
    let stream: ReaderInterface;
    let store: SignalStore;
    let closeProject: () => Promise<void>;
    beforeEach(() => {
      // The resolved ?project=p&doc=d&fresh=1&source=connect open, followed by the HMI view notification.
      const projects = getProjectStore();
      const row = { id: 'd', path: 'cell.glb', name: 'Cell' };
      vi.spyOn(projects, 'getSnapshot').mockReturnValue({
        ...projects.getSnapshot(), backendKind: 'folder', sourceKey: 'connect:lpf_cell',
        project: { schemaVersion: 2, id: 'p', name: 'Plant', documents: [row] },
        documents: [{ ...row, tier: 'user' }],
      });
      const onClose = vi.spyOn(projects, 'setBeforeConnectDocumentClose');
      const uninstall = installConnectActiveDocumentNotifier();
      closeProject = onClose.mock.calls[0][0]!;
      setOpenDocumentBase(documentBase(row.id, row.name, row.path));
      setActiveDocumentView(null);
      expect(connectAutoIntegrationSuppressed()).toBe(true);
      gateway = installFakeGateway({ documentLease: true, webDocument: document });
      stream = new ReaderInterface();
      store = new SignalStore();
      stream.setProviderProvenanceEnabled(false);
      stream.onModelLoaded({} as LoadResult, { signalStore: store, emit: () => {} } as unknown as RVViewer);
      // As in the CONNECT plugin, mirror lease changes into the worker gate.
      const sync = () => stream.setDocumentLeaseGate(true, connectModelValuesAllowed(),
        getConnectLease().leaseId, connectModelValuesReadable());
      const unsubscribe = subscribeConnectLease(sync);
      sync();
      // The grant carries the running document even without a connect_document frame.
      stream.answerLease = requestId => {
        gateway.leaseId = 'viewer';
        gateway.leaseDocument = document;
        stream.deliver({ type: 'lease_result', requestId, ok: true, leaseId: 'viewer', webDocument: gateway.webDocument });
      };
      return () => {
        unsubscribe(); stream.dispose(); uninstall(); setOpenDocumentBase(null);
        vi.restoreAllMocks();
      };
    });

    it('leases the open document, reads deltas and sends PLC inputs without pushing or registering', async () => {
      const { syncConnectFileToContext } = await import('../src/core/hmi/connect-file-sync');
      await stream.connect(settings);
      await syncConnectFileToContext({ projectId: 'p', docId: 'd', ref: 'connect/cell.connect.json' });
      expect(gateway.calls.filter(c => c.path === '/config')).toEqual([]);
      expect(stream.messages.filter(m => m.type === 'lease_request')).toEqual([
        expect.objectContaining({ request: expect.objectContaining({ type: 'lease_activate', ...document }) }),
      ]);
      expect(connectModelValuesReadable()).toBe(true);
      expect(getConnectLease()).toMatchObject({ webDocument: document, leaseId: 'viewer' });
      expect(stream.messages.filter(m => m.type === 'model_gate').at(-1))
        .toMatchObject({ allowed: true, read: true, leaseId: 'viewer', document });
      expect(store.get('Output')).toBe(true);
      stream.deliver({ type: 'delta', signals: { Output: false }, leaseId: 'viewer' });
      stream.onFixedUpdatePre(0.02);
      expect(store.get('Output')).toBe(false);
      stream.writeInput();
      expect(stream.messages).toContainEqual({ type: 'outgoing', signals: { Input: 99 } });
      await closeProject();
      expect(stream.messages).toContainEqual({ type: 'lease_request',
        request: expect.objectContaining({ type: 'lease_release', leaseId: 'viewer' }) });
      expect(connectModelValuesAllowed()).toBe(false);
      expect(gateway.calls.filter(c => c.method !== 'GET')).toEqual([]);
    });

    it('keeps discovery closed until the grant identifies the running configuration', async () => {
      const grant = stream.answerLease!;
      let pending: string | undefined;
      stream.answerLease = id => { pending = id; };
      const connecting = stream.connect(settings);
      await vi.waitFor(() => expect(pending).toBeDefined());
      expect(getConnectLease().switching).toBe(true);
      expect(connectModelValuesReadable()).toBe(false);
      expect(stream.messages.some(m => m.type === 'discover')).toBe(false);
      grant(pending!);
      await connecting;
      expect(connectModelValuesReadable()).toBe(true);
    });

    it.each([{ ...document, documentId: 'other' }, { ...document, projectId: 'other' }])(
      'releases the grant without discovery or writes when the socket opens on %j', async other => {
        gateway.webDocument = other;
        const connecting = stream.connect(settings);
        await vi.waitFor(() => expect(getConnectLease().webDocument).toEqual(other));
        expect(stream.messages).toContainEqual({ type: 'lease_request',
          request: expect.objectContaining({ type: 'lease_release', leaseId: 'viewer' }) });
        expect(stream.messages.some(m => m.type === 'model_gate' && m.leaseId)).toBe(false);
        expect(getConnectLease().leaseId).toBeNull();
        expect(connectModelValuesReadable()).toBe(false);
        expect(connectModelValuesAllowed()).toBe(false);
        stream.writeInput();
        expect(stream.messages.filter(m => ['discover', 'outgoing', 'init_values'].includes(m.type))).toEqual([]);
        stream.disconnect();
        await connecting;
      });

    it('sends an explicit panel edit with the document lease', async () => {
      const { fetchInterfaces, updateInterface } = await import('../src/core/hmi/connect-config-ops');
      gateway.interfaces.push({ id: 's7', type: 'S7', enabled: false, signals: [] });
      await stream.connect(settings);
      await fetchInterfaces();
      expect(gateway.calls.filter(c => c.method !== 'GET')).toEqual([]);
      await updateInterface('s7', { enabled: true });
      expect(gateway.calls.filter(c => c.method !== 'GET')).toEqual([
        expect.objectContaining({ method: 'POST', path: '/config/ops', leaseId: 'viewer' }),
      ]);
      expect(gateway.interfaces[0].enabled).toBe(true);
    });

    it('allows the panel to create an interface explicitly on the gateway', async () => {
      const { runConnectInterfaceCreate } = await import('../src/core/hmi/connect-file-sync');
      vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ writable: false } as ProjectBackend);
      await stream.connect(settings);
      const result = await runConnectInterfaceCreate({ document: 'd', destination: 'gateway',
        interface: { id: 'mqtt', type: 'MQTT', enabled: false } });
      expect(result).toMatchObject({ created: true, interface: { id: 'mqtt' } });
      expect(gateway.calls.filter(c => c.method !== 'GET')).toEqual([
        expect.objectContaining({ method: 'POST', path: '/config/interfaces', leaseId: 'viewer' }),
      ]);
    });

    it('checks the running document again on reconnect without waiting for an announcement', async () => {
      gateway.webDocument = null;
      await stream.connect(settings);
      expect(connectModelValuesAllowed()).toBe(true);
      stream.deliver({ type: 'closed', reason: 'network lost' });
      gateway.webDocument = document;
      await stream.connect(settings);
      expect(getConnectLease().webDocument).toEqual(document);
      expect(gateway.calls.filter(c => c.path === '/config')).toEqual([]);
      expect(stream.messages.filter(m => m.type === 'lease_request')).toHaveLength(2);
    });

    it.each(['held-by-other', 'seat'])('reads the configured folder model when %s names another holder', async reason => {
      const holder = { ...document, documentId: 'other' };
      stream.answerLease = requestId => stream.deliver({ type: 'lease_result', requestId, ok: false,
        reason, webDocument: holder, configDocument: document });
      await stream.connect(settings);
      expect(stream.messages.filter(m => m.type === 'model_gate').at(-1))
        .toMatchObject({ allowed: false, read: true, leaseId: null, document });
      expect(store.get('Output')).toBe(true);
      stream.deliver({ type: 'delta', signals: { Output: false } });
      stream.onFixedUpdatePre(0.02);
      expect(store.get('Output')).toBe(false);
      stream.writeInput();
      expect(stream.messages.filter(m => ['outgoing', 'init_values', 'resync_request'].includes(m.type))).toEqual([]);
      stream.deliver({ type: 'connect_document', generation: 1, webDocument: holder });
      expect(connectModelValuesReadable()).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connectModelValuesReadable()).toBe(true);
      expect(connectModelValuesAllowed()).toBe(false);
    });

    it('keeps a refused same-document tab read-only and follows document announcements', async () => {
      stream.answerLease = requestId => stream.deliver({ type: 'lease_result', requestId, ok: false,
        reason: 'held-by-other', webDocument: document });
      await stream.connect(settings);
      expect(connectModelValuesReadable()).toBe(true);
      expect(connectModelValuesAllowed()).toBe(false);
      stream.writeInput();
      expect(stream.messages.some(m => m.type === 'outgoing')).toBe(false);
      stream.deliver({ type: 'connect_document', generation: 1, webDocument: { ...document, documentId: 'other' } });
      expect(connectModelValuesReadable()).toBe(false);
      stream.deliver({ type: 'connect_document', generation: 2, webDocument: document });
      expect(connectModelValuesReadable()).toBe(true);
      expect(connectModelValuesAllowed()).toBe(false);
    });
  });

  it.each(['held-by-other', 'seat'])('%s never reads a foreign configuration even if the holder matches', async reason => {
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false,
      reason, webDocument: document, configDocument: { ...document, projectId: 'other' } }));
    await transitionConnectDocument(document);
    expect(connectModelValuesReadable()).toBe(false);
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it.each([undefined, null])('keeps same-document host reads with configDocument %s', async configDocument => {
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false,
      reason: 'seat', webDocument: document, configDocument }));
    await transitionConnectDocument(document);
    expect(connectModelValuesReadable()).toBe(true);
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it.each(['held-by-other', 'seat'])('%s admits the same document without writes', async reason => {
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason, webDocument: document }));
    await transitionConnectDocument(document);
    expect(connectModelValuesReadable()).toBe(true);
    expect(connectModelValuesAllowed()).toBe(false);
    await retryConnectDocumentLease();
    expect(connectModelValuesReadable()).toBe(true);
  });

  it.each(['held-by-other', 'seat'])('%s isolates another document, project or missing document', async reason => {
    for (const webDocument of [{ ...document, documentId: 'other' }, { ...document, projectId: 'other' }, null]) {
      resetConnectDocumentLease(); configureDocumentLease(true);
      setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason, webDocument }));
      await transitionConnectDocument(document);
      expect(connectModelValuesReadable()).toBe(false);
      expect(connectModelValuesAllowed()).toBe(false);
    }
  });

  it('withdraws reader admission immediately on a document/configuration change', async () => {
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason: 'seat', webDocument: document }));
    await transitionConnectDocument(document);
    setConnectWebDocument({ ...document, documentId: 'other' });
    expect(connectModelValuesReadable()).toBe(false);
    const switching = transitionConnectDocument({ ...document, documentId: 'other' });
    expect(connectModelValuesReadable()).toBe(false);
    await switching;
    expect(connectModelValuesReadable()).toBe(false);
  });

  it('rechecks the server document after displacement before admitting reads', async () => {
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason: 'seat', webDocument: { ...document, documentId: 'other' } }));
    adoptConnectDocumentLease('mine', document, document);
    revokeConnectDocumentLease();
    expect(connectModelValuesReadable()).toBe(false);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(connectModelValuesAllowed()).toBe(false);
    expect(connectModelValuesReadable()).toBe(false);
  });

  it('applies controller inputs/outputs and completes local replay after reconnect without outbound writes', async () => {
    const stream = new ReaderInterface();
    const store = new SignalStore();
    store.register('Unset', 'Model/Unset', 9, 'PLCInputFloat');
    store.register('Flow.Run', 'Conveyor/Flow.Run', false);
    const nodes = new NodeRegistry();
    const node = new Object3D(); node.name = 'Conveyor'; node.userData.realvirtual = { Conveyor: {} }; new Scene().add(node);
    nodes.registerNode('Conveyor', node);
    const bindings = new SignalBindingManager(store, nodes);
    bindings.bind('Conveyor', node, { slot: 'Flow.Run', signal: 'Output', interfaceId: stream.id, direction: 'plcOutput', enabled: true });
    const replay = new SignalReapplyRegistry();
    let component: SignalValue | undefined;
    replay.register('Output', () => { component = store.get('Output'); });
    const viewer = { signalStore: store, signalBindingManager: bindings, emit: (event: string) => {
      if (event === 'interface-signals-synced') replay.reapplyAll();
    } } as unknown as RVViewer;
    stream.onModelLoaded({} as LoadResult, viewer);
    stream.setDocumentLeaseGate(true, false, null, true);
    const settings = { wsPath: '/ws', wsAddress: 'localhost', wsPort: 7000 } as InterfaceSettings;
    try {
      for (const value of [true, false]) {
        await stream.connect(settings);
        stream.deliver({ type: 'delta', signals: { Input: 42, Output: value }, leaseId: 'other-owner' });
        for (let tick = 0; tick < 3; tick++) {
          stream.onFixedUpdatePre(0.02);
          bindings.tick(0.02);
          stream.onFixedUpdatePost(0.02);
        }
        expect(store.get('Input')).toBe(42);
        expect(store.get('Output')).toBe(value);
        expect(store.get('Flow.Run')).toBe(value);
        expect(bindings.isLive('Conveyor')).toBe(true);
        expect(component).toBe(value);
        // A reset still replays the registered input from current controller levels.
        component = undefined;
        replay.reapplyAll();
        expect(component).toBe(value);
        stream.disconnect();
        stream.setDocumentLeaseGate(true, false, null, true);
      }
      expect(stream.messages.filter(m => ['outgoing', 'init_values', 'resync_request'].includes(m.type))).toEqual([]);
    } finally { stream.dispose(); bindings.dispose(); }
  });

  it('routes seat capability/state and correlates takeover results on the live interface', async () => {
    const stream = new ReaderInterface();
    stream.setProviderProvenanceEnabled(false);
    stream.setDocumentLeaseGate(false, false, null, true);
    try {
      await stream.connect({ wsPath: '/ws', wsAddress: 'localhost', wsPort: 7000 } as InterfaceSettings);
      stream.deliver({ type: 'write_seat_capability' });
      stream.deliver({ type: 'write_seat', max: 1, used: 1, mine: false, generation: 2, holder: 'session abc' });
      expect(getConnectWriteSeat()).toMatchObject({ supported: true, holder: 'session abc', mine: false });
      const taking = requestWriteSeatTakeover(document);
      const sent = stream.messages.at(-1);
      expect(sent?.type).toBe('seat_request');
      if (sent?.type !== 'seat_request') throw new Error('Missing seat request');
      stream.deliver({ type: 'write_seat_takeover_result', requestId: 'unrelated', ok: false });
      expect(getConnectWriteSeat().mine).toBe(false);
      stream.deliver({ type: 'write_seat_takeover_result', requestId: sent.request.requestId!, ok: true, leaseId: 'taken', webDocument: document });
      await taking;
      expect(getConnectWriteSeat().mine).toBe(true);
      expect(getConnectLease().leaseId).toBe('taken');
    } finally { stream.dispose(); }
  });
});
