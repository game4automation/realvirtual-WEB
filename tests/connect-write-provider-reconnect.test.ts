// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { ConnectPlugin, RECONCILE_DEBOUNCE_MS } from '../src/plugins/connect-plugin';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import { connectToServer, getConnectSnapshot, hasLoadedConnectInterfaces, _resetConnectStore, subscribeConnectStore } from '../src/core/hmi/connect-store';
import { configureDocumentLease, connectModelValuesAllowed, setConnectLeaseTransport,
  transitionConnectDocument } from '../src/core/hmi/connect-document-lease';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { getProjectStore } from '../src/core/project/project-store';
import { installConfigGateway } from './helpers/connect-config-gateway';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  setOpenDocumentBase(null);
  vi.useRealTimers(); vi.restoreAllMocks(); _resetConnectStore();
});
async function settle(): Promise<void> { for (let i = 0; i < 40; i++) await Promise.resolve(); }

describe('CONNECT owner provider snapshot and internal stream reconnect', () => {
  it.each(['loaded', 'boot-pending'] as const)('#2: a lease with %s interfaces reconciles pending feedback after 2.5 s automatically', async bootState => {
    _resetConnectStore();
    const gw = installConfigGateway();
    gw.interfaces = [{ id: 'plc', type: 'S7', enabled: true,
      signals: [{ name: 'A', type: 'PLCInputBool' }] }];
    const releaseBoot = bootState === 'boot-pending' ? gw.holdNext('/config/interfaces') : null;
    const boot = connectToServer();
    if (releaseBoot) await vi.waitFor(() => expect(gw.calls['/config/interfaces']).toBe(1));
    else await boot;

    // Only the open-document input is supplied here. Lease transitions, REST refresh,
    // provider registration and the readiness predicate all use production code.
    const project = getProjectStore();
    const document = { id: 'owned', path: 'models/Owned.glb', name: 'Owned', tier: 'user' as const };
    vi.spyOn(project, 'getSnapshot').mockReturnValue({ ...project.getSnapshot(),
      project: { schemaVersion: 1, id: 'project', name: 'Project', documents: [document] },
      documents: [document] });
    setOpenDocumentBase(documentBase('owned', 'Owned', 'models/Owned.glb'));
    configureDocumentLease(true);
    setConnectLeaseTransport(async request => ({ type: 'lease_result', requestId: 'lease', ok: true,
      ...(request.type === 'lease_activate' ? { leaseId: 'L', webDocument: request } : {}) }));
    const releaseLease = gw.holdNext('/config/interfaces');
    await transitionConnectDocument({ projectId: 'project', documentId: 'owned' });
    expect(connectModelValuesAllowed()).toBe(true);
    expect(hasLoadedConnectInterfaces()).toBe(false);
    if (releaseBoot) {
      releaseBoot([]); await boot;
      expect(getConnectSnapshot().interfaces).toEqual([]);
      expect(hasLoadedConnectInterfaces()).toBe(false);
    }
    releaseLease();
    await vi.waitFor(() => {
      expect(hasLoadedConnectInterfaces()).toBe(true);
      expect(getConnectSnapshot().interfaces.map(iface => iface.id)).toEqual(['plc']);
    }, { timeout: 1000 });

    vi.useFakeTimers(); vi.setSystemTime(1000);
    const messages: TransportInboundMessage[] = [];
    let stream: WebSocketRealtimeInterface | undefined;
    let deliver: (message: TransportOutboundMessage) => void = () => {};
    vi.spyOn(WebSocketRealtimeInterface.prototype as unknown as { createPort(): TransportPort }, 'createPort')
      .mockImplementation(function (this: WebSocketRealtimeInterface) {
        stream = this;
        return {
          onMessage: callback => { deliver = callback; }, terminate: () => {},
          postMessage: message => {
            messages.push(message);
            if (message.type === 'connect') {
              deliver({ type: 'write_reconcile_capability' }); deliver({ type: 'open' });
            }
            if (message.type === 'discover') deliver({ type: 'import_answer',
              signals: { A: false, B: false }, signalTypes: { A: 'PLCInputBool', B: 'PLCInputBool' } });
            if (message.type === 'resync_request') {
              const request = message.request;
              if (request.type === 'resync_begin') deliver({ type: 'resync_ready', requestId: request.requestId!, ok: true });
              if (request.type === 'resync_end') deliver({ type: 'resync_result', requestId: request.requestId!, ok: true, interfaces: ['plc'] });
            }
          },
        };
      });
    const store = new SignalStore(); const registry = new NodeRegistry();
    const manager = new SignalBindingManager(store, registry);
    for (const [name, path] of [['A', 'Sensor'], ['B', 'Pending']]) {
      const node = new Object3D(); node.name = path; node.userData.realvirtual = { Sensor: {} };
      registry.registerNode(path, node);
      const sensor = new RVSensor(node, new AABB()); registry.register('Sensor', path, sensor);
      if (name === 'A') sensor.applyPhysicsResult({ getName: () => 'Part' } as never);
      store.register(name, `__iface__/${name}`, false, 'PLCInputBool');
      manager.bind(path, node, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
        signal: name, interfaceId: 'plc', direction: 'plcInput', enabled: true });
    }
    const plugin = new ConnectPlugin();
    disposers.push(() => { plugin.dispose(); manager.dispose(); });
    plugin.onModelLoaded({} as LoadResult, { signalStore: store, signalBindingManager: manager,
      loadTrust: { trusted: true }, on: () => () => {}, emit: () => {}, setConnectionState: () => {},
    } as unknown as RVViewer);
    await vi.waitFor(() => expect(plugin.streamConnectionState).toBe('connected'), { timeout: 5000 });
    await settle();
    expect(stream?.providerSnapshotApplied?.()).toBe(true);
    await vi.advanceTimersByTimeAsync(RECONCILE_DEBOUNCE_MS); await settle();
    const storeChanged = vi.fn(); disposers.push(subscribeConnectStore(storeChanged));
    const tick = () => { plugin.onFixedUpdatePre(0.02); manager.tick(0.02); plugin.onFixedUpdatePost(0.02); };
    const frames = (type: string) => messages.flatMap(m => m.type === 'resync_request' && m.request.type === type ? [m.request] : []);
    const start = Date.now();
    deliver({ type: 'delta', leaseId: 'L', signals: { A: false, B: false } }); tick(); tick();
    expect(manager.getBindingLiveness('Sensor', 'SensorOccupied', '.')).toBe('live');
    expect(manager.getBindingLiveness('Pending', 'SensorOccupied', '.')).toBe('pending');
    vi.setSystemTime(start + 2499); tick(); await settle();
    expect(frames('resync_begin')).toEqual([]);
    expect(frames('resync_end')).toEqual([]);
    vi.setSystemTime(start + 2500); tick(); await settle();
    expect(frames('resync_begin')).toHaveLength(1);
    expect(frames('resync_end')).toHaveLength(1);
    expect(frames('resync_end')[0].complete).toBe(true);
    expect(frames('data').map(frame => frame.signals)).toEqual([{ A: true }]);
    expect(manager.getBindingLiveness('Pending', 'SensorOccupied', '.')).toBe('pending');
    expect(storeChanged).not.toHaveBeenCalled();
  });

  it('#4: restarts the provider grace period without a store notification or a manual provider marker', async () => {
    _resetConnectStore();
    const gw = installConfigGateway();
    gw.interfaces = [{ id: 'plc', type: 'S7', enabled: true,
      signals: [{ name: 'A', type: 'PLCInputBool' }] }];
    await connectToServer();
    // Freeze only the interface lifecycle timers. No plugin polling is needed: its
    // real onModelLoaded installs the owner predicate and applies the REST providers.
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const messages: TransportInboundMessage[] = [];
    let deliver: (message: TransportOutboundMessage) => void = () => {};
    vi.spyOn(WebSocketRealtimeInterface.prototype as unknown as { createPort(): TransportPort }, 'createPort')
      .mockImplementation(() => ({
        onMessage: callback => { deliver = callback; },
        terminate: () => {},
        postMessage: message => {
          messages.push(message);
          if (message.type === 'connect') {
            deliver({ type: 'write_reconcile_capability' }); deliver({ type: 'open' });
          }
          if (message.type === 'discover') deliver({ type: 'import_answer',
            signals: { A: false, B: false }, signalTypes: { A: 'PLCInputBool', B: 'PLCInputBool' } });
          if (message.type === 'resync_request') {
            const request = message.request;
            if (request.type === 'resync_begin') deliver({ type: 'resync_ready', requestId: request.requestId!, ok: true });
            if (request.type === 'resync_end') deliver({ type: 'resync_result', requestId: request.requestId!, ok: true, interfaces: ['plc'] });
          }
        },
      }));
    const store = new SignalStore(); const registry = new NodeRegistry();
    const manager = new SignalBindingManager(store, registry);
    for (const [name, path] of [['A', 'Sensor'], ['B', 'Pending']]) {
      const node = new Object3D(); node.name = path; node.userData.realvirtual = { Sensor: {} };
      registry.registerNode(path, node);
      const sensor = new RVSensor(node, new AABB()); registry.register('Sensor', path, sensor);
      if (name === 'A') sensor.applyPhysicsResult({ getName: () => 'Part' } as never);
      store.register(name, `__iface__/${name}`, false, 'PLCInputBool');
      manager.bind(path, node, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
        signal: name, interfaceId: 'plc', direction: 'plcInput', enabled: true });
    }
    const plugin = new ConnectPlugin();
    disposers.push(() => { plugin.dispose(); manager.dispose(); });
    plugin.onModelLoaded({} as LoadResult, { signalStore: store, signalBindingManager: manager,
      loadTrust: { trusted: true }, on: () => () => {}, emit: () => {}, setConnectionState: () => {},
    } as unknown as RVViewer);
    // The dynamic handshake module loads before the port is made. vi.waitFor advances
    // fake timers; do not use it in the measured grace interval below.
    await vi.waitFor(() => expect(plugin.streamConnectionState).toBe('connected'), { timeout: 5000 });
    await settle();
    const tick = () => { plugin.onFixedUpdatePre(0.02); manager.tick(0.02); plugin.onFixedUpdatePost(0.02); };
    const frames = (type: string) => messages.flatMap(m => m.type === 'resync_request' && m.request.type === type ? [m.request] : []);
    deliver({ type: 'delta', signals: { A: false, B: false } }); tick(); tick();
    vi.setSystemTime(Date.now() + 2500); tick(); await settle();
    expect(frames('resync_end')).toHaveLength(1);
    // Finish the model-load configuration report before observing the reconnect.
    // setSystemTime above leaves its debounce pending; otherwise it fires during
    // the reconnect delay and notifies the CONNECT store inside the measured window.
    await vi.advanceTimersByTimeAsync(RECONCILE_DEBOUNCE_MS); await settle();
    const storeChanged = vi.fn(); disposers.push(subscribeConnectStore(storeChanged));

    deliver({ type: 'closed', reason: 'network lost' });
    await vi.advanceTimersByTimeAsync(500); await settle();
    expect(messages.filter(m => m.type === 'connect')).toHaveLength(2);
    expect(plugin.streamConnectionState).toBe('connected');
    expect(storeChanged).not.toHaveBeenCalled();
    const reconnectedAt = Date.now();
    deliver({ type: 'delta', signals: { A: false, B: false } }); tick(); tick();
    expect(manager.getBindingLiveness('Sensor', 'SensorOccupied', '.')).toBe('live');
    expect(manager.getBindingLiveness('Pending', 'SensorOccupied', '.')).toBe('pending');
    vi.setSystemTime(reconnectedAt + 2499); tick(); await settle();
    expect(frames('resync_begin')).toHaveLength(1);
    expect(frames('resync_end')).toHaveLength(1);
    vi.setSystemTime(reconnectedAt + 2500); tick(); await settle();
    expect(frames('resync_begin')).toHaveLength(2);
    expect(frames('resync_end')).toHaveLength(2);
    expect(frames('resync_end')[1].complete).toBe(true);
    expect(frames('data').map(frame => frame.signals)).toEqual([{ A: true }, { A: true }]);
    expect(storeChanged).not.toHaveBeenCalled();
  });
});
