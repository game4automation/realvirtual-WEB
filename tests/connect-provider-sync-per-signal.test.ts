// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectPlugin, connectOwnerLabels } from '../src/plugins/connect-plugin';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import { _resetConnectStore, disconnectFromServer, connectToServer, fetchInterfaces, fetchStatus, getConnectSnapshot } from '../src/core/hmi/connect-store';
import type { ConnectInterface } from '../src/core/hmi/connect-types';
import { setServerUrl } from '../src/core/hmi/connect-store';
import { adoptConnectDocumentLease, configureDocumentLease } from '../src/core/hmi/connect-document-lease';
import { getProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { isSignalSourceSynchronized } from '../src/core/engine/rv-signal-sync';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { installConfigGateway } from './helpers/connect-config-gateway';

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers(); vi.restoreAllMocks(); setOpenDocumentBase(null); _resetConnectStore();
});

function source(id: string, names: string[], topic?: string): ConnectInterface {
  const signals = names.map(name => ({ name, type: 'PLCOutputBool', protocolAddress: '', record: false }));
  return { id, type: topic === undefined ? 'S7' : 'MQTT', enabled: true,
    signals: topic === undefined ? signals : [],
    ...(topic === undefined ? {} : { topics: [{ topic, mode: 'Json' as const, signals }] }) };
}

async function setup(interfaces: ConnectInterface[]) {
  _resetConnectStore();
  const gateway = installConfigGateway();
  gateway.interfaces = interfaces;
  const statuses = Object.fromEntries(interfaces.map(iface => [iface.id, 'Connected']));
  const gatewayFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).pathname === '/status') return Promise.resolve(new Response(JSON.stringify({
      interfaces: Object.entries(statuses).map(([id, status]) => ({ id, status })),
    }), { headers: { 'Content-Type': 'application/json' } }));
    return gatewayFetch(input, init);
  });
  await connectToServer();
  await fetchStatus();
  vi.useFakeTimers();
  vi.spyOn(WebSocketRealtimeInterface.prototype as unknown as { createPort(): TransportPort }, 'createPort')
    .mockImplementation(() => {
      let deliver: Parameters<TransportPort['onMessage']>[0] = () => {};
      return { onMessage: callback => { deliver = callback; }, terminate: () => {},
        postMessage: message => {
          if (message.type === 'connect') deliver({ type: 'open' });
          if (message.type === 'discover') deliver({ type: 'import_answer', signals: {}, signalTypes: {} });
        } };
    });
  const store = new SignalStore();
  const manager = new SignalBindingManager(store, new NodeRegistry());
  const plugin = new ConnectPlugin();
  disposers.push(() => { plugin.dispose(); manager.dispose(); });
  const viewer = { signalStore: store, signalBindingManager: manager, loadTrust: { trusted: true },
    on: () => () => {}, emit: () => {}, setConnectionState: () => {}, } as unknown as RVViewer;
  plugin.init();
  plugin.onModelLoaded({} as LoadResult, viewer);
  await vi.waitFor(() => expect(plugin.streamConnectionState).toBe('connected'), { timeout: 5000 });
  return { gateway, statuses, store, plugin, viewer };
}

describe('CONNECT provider synchronization per signal', () => {
  it.each(['document', 'project', 'gateway', 'lease'] as const)(
    'discards the previous projection and a delayed interface answer on %s switch', async change => {
      const { gateway, store } = await setup([source('A', ['Run'])]);
      expect(store.plcMeta('Run')?.interfaceId).toBe('A');
      const previous = getConnectSnapshot().serverUrl;
      const path = '/config/interfaces';
      const calls = gateway.calls[path];
      const release = gateway.holdNext(path, { abortable: false });
      const late = fetchInterfaces();
      await vi.waitFor(() => expect(gateway.calls[path]).toBe(calls + 1));
      gateway.interfaces = [];
      if (change === 'document') {
        setOpenDocumentBase(documentBase('other', 'Other', 'other.glb'));
      } else if (change === 'project') {
        const project = getProjectStore();
        vi.spyOn(project, 'getSnapshot').mockReturnValue({
          ...project.getSnapshot(), project: { id: 'other' },
        } as ProjectSnapshot);
      } else if (change === 'gateway') {
        setServerUrl('http://localhost:55123');
      } else {
        configureDocumentLease(true);
        const document = { projectId: null, documentId: 'other' };
        adoptConnectDocumentLease('other-lease', document, document);
      }
      // A status notification also exposes the stubbed project change to the plugin.
      await fetchStatus();
      expect(store.plcMeta('Run')).toBeUndefined();
      release([source('late', ['Old'])]);
      await late;
      expect(getConnectSnapshot().interfaces.some(row => row.id === 'late')).toBe(false);
      expect(store.plcMeta('Old')).toBeUndefined();
      gateway.interfaces = [source('new', ['Fresh'])];
      await fetchInterfaces();
      expect(store.plcMeta('Fresh')?.interfaceId).toBe('new');
      if (change === 'gateway') setServerUrl(previous);
    },
  );

  it('retains stale metadata until the same gateway confirms an empty list', async () => {
    const { gateway, store } = await setup([source('A', ['Run'])]);
    store.createWriter('panel', 'hmi').set('Run', true, 1);
    expect(store.getActivity('Run', 2, 'live')).toBe('live');
    disconnectFromServer();
    expect(store.plcMeta('Run')?.interfaceId).toBe('A');
    expect(store.getActivity('Run', 3, 'live')).toBe('stale');
    gateway.interfaces = [];
    await connectToServer();
    expect(store.getSignalMeta('Run')).toBeUndefined();
  });

  it('drops the projection on teardown and keeps authored data', async () => {
    const { store, plugin } = await setup([source('A', ['Run'])]);
    store.setSignalMeta('Run', { comment: 'Local' });
    expect(store.plcMeta('Run')?.interfaceId).toBe('A');
    plugin.onDeactivate();
    expect(store.getSignalMeta('Run')).toStrictEqual({ comment: 'Local' });
  });

  it('gates two S7 providers independently behind the same reconnecting stream', async () => {
    const { store, statuses } = await setup([source('A', ['Run']), source('B', ['Stop'])]);
    statuses.B = 'Stopped';
    await fetchStatus();
    store.setInterfaceSynchronized('websocket-realtime', false);
    expect(isSignalSourceSynchronized(store, 'Run')).toBe(false);
    expect(store.isInterfaceSynchronized('unknown')).toBe(false);
    store.setInterfaceSynchronized('websocket-realtime', true);
    expect(isSignalSourceSynchronized(store, 'Run')).toBe(true);
    expect(isSignalSourceSynchronized(store, 'Stop')).toBe(false);
    store.setInterfaceSynchronized('websocket-realtime', false);
    expect(isSignalSourceSynchronized(store, 'Run')).toBe(false);
  });

  it.each([undefined, 'plant/outputs'])('withdraws only q1 while its interface stays connected (topic %s)', async topic => {
    const { gateway, store, plugin } = await setup([source('A', ['q1', 'q2'], topic)]);
    expect(store.hasSignalProvider({ interfaceId: 'A', topic, signal: 'q1' })).toBe(true);
    expect(store.hasSignalProvider({ interfaceId: 'A', topic, signal: 'q2' })).toBe(true);
    gateway.interfaces = [source('A', ['q2'], topic)];
    await fetchInterfaces();
    // Regression: the old key-only diff left q1 registered when q2 kept the key alive.
    expect(store.getSignalProviders('q1').filter(provider => provider.interfaceId === 'A')).toEqual([]);
    expect(store.hasSignalProvider({ interfaceId: 'A', topic, signal: 'q2' })).toBe(true);
    expect(store.isSignalProviderConnected({ interfaceId: 'A', topic })).toBe(true);
    expect(plugin.streamConnectionState).toBe('connected');
    gateway.interfaces = [source('A', [], topic)];
    await fetchInterfaces();
    expect(store.getSignalProviders('q2')).toEqual([]);
    expect(store.signalProviderCount).toBe(0);
    expect(store.isSignalProviderConnected({ interfaceId: 'A', topic })).toBe(false);
  });

  it.each(['disabled', 'Stopped', 'Error'])('keeps a %s source registered but disconnected while the gateway stays connected', async status => {
    const a = source('A', ['q1', 'q2']);
    const b = source('B', ['other']);
    const { gateway, statuses, store, plugin } = await setup([a, b]);
    if (status === 'disabled') {
      gateway.interfaces = [{ ...a, enabled: false }, b];
      await fetchInterfaces();
    } else {
      statuses.A = status;
      await fetchStatus();
    }
    for (const signal of ['q1', 'q2']) {
      expect(store.hasSignalProvider({ interfaceId: 'A', signal })).toBe(true);
    }
    expect(store.isSignalProviderConnected({ interfaceId: 'A' })).toBe(false);
    expect(store.hasSignalProvider({ interfaceId: 'B', signal: 'other' })).toBe(true);
    expect(store.isSignalProviderConnected({ interfaceId: 'B' })).toBe(true);
    expect(getConnectSnapshot().state).toBe('connected');
    expect(plugin.streamConnectionState).toBe('connected');
  });

  it('moves the same signal names from interface A to interface B', async () => {
    const { gateway, store } = await setup([source('A', ['q1', 'q2'])]);
    gateway.interfaces = [source('B', ['q1', 'q2'])];
    await fetchInterfaces();
    for (const signal of ['q1', 'q2']) {
      expect(store.getSignalProviders(signal).map(provider => provider.interfaceId)).toEqual(['B']);
    }
    expect(store.isSignalProviderConnected({ interfaceId: 'A' })).toBe(false);
    expect(store.isSignalProviderConnected({ interfaceId: 'B' })).toBe(true);
  });

  it('keeps two interfaces advertising the same name distinct and removes them on detach', async () => {
    const { store, plugin, viewer } = await setup([source('A', ['q1']), source('B', ['q1'])]);
    expect(store.getSignalProviders('q1').map(provider => provider.interfaceId).sort()).toEqual(['A', 'B']);
    plugin.onModelCleared(viewer);
    expect(store.getSignalProviders('q1')).toEqual([]);
    expect(store.signalProviderCount).toBe(0);
  });

  it('supplies CONNECT display labels with an interface id fallback', () => {
    const label = connectOwnerLabels({ ...getConnectSnapshot(),
      interfaces: [{ ...source('A', []), name: 'Robot' }, source('B', [])] });
    expect(label('A')).toBe('Robot');
    expect(label('B')).toBe('B');
    expect(label('unknown')).toBe('unknown');
  });
});
