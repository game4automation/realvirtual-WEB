// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { createConnectCommandDescriptors } from '../src/core/hmi/connect-commands';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { setConnectWriteResyncTransport, connectWriteDrops, connectWriteResyncResults, fetchInterfaces, _resetConnectStore, type ConnectWriteResyncResult } from '../src/core/hmi/connect-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

class TransportSocket extends WebSocketRealtimeInterface {
  readonly messages: TransportInboundMessage[] = [];
  refuse = false;
  capable = true;
  silent = false;
  holdDiscovery = false;
  holdResult = false;
  holdReady = false;
  readonly discoverySignals: Record<string, boolean | number> = { A: false };
  readonly discoveryTypes: Record<string, string> = { A: 'PLCInputBool' };
  deliver: (message: TransportOutboundMessage) => void = () => {};
  discover(): void { this.deliver({ type: 'import_answer', signals: this.discoverySignals, signalTypes: this.discoveryTypes }); }
  protected override createPort() {
    let deliver: (message: TransportOutboundMessage) => void = () => {};
    return {
      onMessage: (callback: typeof deliver) => { deliver = callback; this.deliver = callback; },
      terminate: () => {},
      postMessage: (message: TransportInboundMessage) => {
        this.messages.push(message);
        if (message.type === 'connect') {
          if (this.capable) deliver({ type: 'write_reconcile_capability' });
          deliver({ type: 'open' });
        }
        if (message.type === 'discover' && !this.holdDiscovery) this.discover();
        if (message.type === 'resync_request') {
          if (this.silent) return;
          const request = message.request;
          if (request.type === 'resync_begin' && !this.holdReady) deliver({ type: 'resync_ready', requestId: request.requestId!, ok: !this.refuse, reason: this.refuse ? 'lease' : undefined, signals: ['A'] });
          if (request.type === 'resync_end' && !this.holdResult) deliver({ type: 'resync_result', requestId: request.requestId!, ok: true, interfaces: ['plc'] });
        }
      },
    };
  }
}
// Isolated frame-batching tests use synthetic levels; the lifecycle regressions
// below instantiate TransportSocket and the real manager/store/sensor instead.
class Socket extends TransportSocket {
  levels = new Map<string, boolean | number>();
  protected override collectOutgoingLevels(): Map<string, boolean | number> { return this.levels; }
}
const settings = { wsPath: '/ws', wsAddress: 'localhost', wsPort: 7000 } as InterfaceSettings;
async function settleHandshake(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }

const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); });

function realFeedbackFixture(mapped = false, socket = new TransportSocket()) {
  socket.setProviderProvenanceEnabled(false); // CONNECT's REST snapshot owns providers.
  const store = new SignalStore();
  store.register('A', mapped ? 'Sensor' : '__iface__/A', mapped, 'PLCInputBool');
  const registry = new NodeRegistry();
  const scene = new Scene();
  const node = new Object3D(); node.name = 'Sensor'; node.userData.realvirtual = mapped ? { PLCInputBool: {} } : { Sensor: {} }; scene.add(node);
  registry.registerNode('Sensor', node);
  const sensor = new RVSensor(node, new AABB()); registry.register('Sensor', 'Sensor', sensor);
  if (mapped) registry.register('PLCInputBool', 'Sensor', { signalName: 'A' });
  sensor.applyPhysicsResult({ getName: () => 'Part' } as never); // unchanged through reconnect
  const manager = new SignalBindingManager(store, registry);
  manager.bind('sensor', node, { kind: mapped ? 'mapped-signal' : 'direct-feedback', componentPath: '.', slot: mapped ? 'Value' : 'SensorOccupied',
    signal: 'A', interfaceId: 'plc', direction: 'plcInput', enabled: true });
  const events: string[] = [];
  const viewer = { signalStore: store, signalBindingManager: manager, emit: (event: string) => events.push(event),
    setConnectionState: () => {} } as unknown as RVViewer;
  socket.onModelLoaded({} as LoadResult, viewer);
  const tick = () => { socket.onFixedUpdatePre(0.02); manager.tick(0.02); socket.onFixedUpdatePost(0.02); };
  const frames = (type: string) => socket.messages.flatMap(m => m.type === 'resync_request' && m.request.type === type ? [m.request] : []);
  const provider = () => {
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'A' }, true);
    socket.markFeedbackProviderSnapshotApplied?.(); // Old-code controls must fail on frames, not a missing hook.
  };
  disposers.push(() => { socket.dispose(); manager.dispose(); });
  return { socket, store, manager, sensor, registry, scene, events, viewer, tick, frames, provider };
}

function addPendingFeedback(f: ReturnType<typeof realFeedbackFixture>): void {
  const node = new Object3D(); node.name = 'Pending'; node.userData.realvirtual = { Sensor: {} };
  f.scene.add(node); f.registry.registerNode('Pending', node);
  f.registry.register('Sensor', 'Pending', new RVSensor(node, new AABB()));
  f.store.register('B', '__iface__/B', false, 'PLCInputBool');
  f.manager.bind('pending', node, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
    signal: 'B', interfaceId: 'plc', direction: 'plcInput', enabled: true });
  f.socket.discoverySignals.B = false; f.socket.discoveryTypes.B = 'PLCInputBool';
}

describe('automatic write reconciliation with real feedback authority', () => {
  it('R1: starts the pending-provider grace period only after a provider snapshot is applied', async () => {
    const f = realFeedbackFixture(); addPendingFeedback(f);
    const start = 1000; const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    await f.socket.connect(settings);
    f.socket.deliver({ type: 'delta', signals: { A: false, B: false } }); f.tick(); f.tick();
    now.mockReturnValue(start + 5000); f.tick(); await settleHandshake();
    expect(f.manager.feedbackReconcileReady).toBe(false);
    expect(f.frames('resync_end')).toEqual([]); // No missing-snapshot fallback before 30 s.
    expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1);

    f.provider(); f.tick(); await settleHandshake();
    expect(f.manager.getBindingLiveness('sensor', 'SensorOccupied', '.')).toBe('live');
    expect(f.manager.getBindingLiveness('pending', 'SensorOccupied', '.')).toBe('pending');
    now.mockReturnValue(start + 7499); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toEqual([]);
    now.mockReturnValue(start + 7500); f.tick(); await settleHandshake();
    expect(f.frames('data').map(frame => frame.signals)).toEqual([{ A: true }]);
    expect(f.frames('resync_end')).toHaveLength(1);
    expect(f.frames('resync_end')[0].complete).toBe(true);
  });

  it('#6: reconciles the live subset after 30 s when REST providers fail, without extending the limit on rediscovery', async () => {
    const f = realFeedbackFixture(); addPendingFeedback(f);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unavailable', { status: 503 }));
    await fetchInterfaces(); // Production swallows this error; no snapshot was applied.
    f.store.registerSignalProvider({ interfaceId: 'plc', signal: 'A' }, true);
    await f.socket.connect(settings);
    f.socket.deliver({ type: 'delta', signals: { A: false, B: false } }); f.tick(); f.tick();
    expect(f.manager.getBindingLiveness('sensor', 'SensorOccupied', '.')).toBe('live');
    expect(f.manager.getBindingLiveness('pending', 'SensorOccupied', '.')).toBe('pending');
    now.mockReturnValue(16_000); await f.socket.rediscover(); f.tick();
    now.mockReturnValue(30_999); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toEqual([]);
    now.mockReturnValue(31_000); f.tick(); await settleHandshake();
    expect(f.frames('data').map(frame => frame.signals)).toEqual([{ A: true }]);
    expect(f.frames('resync_end')).toHaveLength(1);
    expect(f.frames('resync_end')[0].complete).toBe(true);
    expect(f.manager.feedbackReconcileReady).toBe(false);
    f.store.registerSignalProvider({ interfaceId: 'plc', signal: 'B' }, true);
    f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(2);
    expect(f.frames('data').at(-1)?.signals).toEqual({ A: true, B: false });
  });

  it('R2: keeps the provider deadline through rediscovery and restarts it only on connect or gate changes', async () => {
    const f = realFeedbackFixture(); addPendingFeedback(f);
    const start = 1000; const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false, B: false } }); f.tick(); f.tick();
    now.mockReturnValue(start + 1000);
    await f.socket.rediscover(); f.provider(); f.tick(); await settleHandshake();
    now.mockReturnValue(start + 2499); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toEqual([]);
    now.mockReturnValue(start + 2500); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1); // Rediscovery must not postpone this to 3500 ms.

    now.mockReturnValue(start + 3000); f.socket.setDocumentLeaseGate(true, false, null);
    now.mockReturnValue(start + 4000); f.socket.setDocumentLeaseGate(true, true, 'L');
    await vi.waitFor(() => expect(f.socket.messages.filter(m => m.type === 'discover')).toHaveLength(3));
    f.provider(); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1);
    now.mockReturnValue(start + 6499); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1);
    now.mockReturnValue(start + 6500); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(2);

    now.mockReturnValue(start + 7000); f.socket.disconnect(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', leaseId: 'L', signals: { A: false, B: false } }); f.tick(); f.tick();
    now.mockReturnValue(start + 9499); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(2);
    now.mockReturnValue(start + 9500); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(3);
    expect(f.frames('data').map(frame => frame.signals)).toEqual([{ A: true }, { A: true }, { A: true }]);
  });

  it.each(['retained', 'replaced'] as const)('R3: reloads on an existing connection with a %s real binding manager', async managerKind => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    f.tick(); f.tick(); // Advance the real manager beyond the discovery baseline.
    await f.socket.rediscover(); f.tick(); await settleHandshake();
    const completed = f.frames('resync_end').length;
    expect(completed).toBe(2);
    f.socket.onModelCleared();
    let reloaded = f;
    if (managerKind === 'replaced') {
      f.manager.dispose();
      reloaded = realFeedbackFixture(false, f.socket);
      reloaded.provider();
    } else {
      f.socket.onModelLoaded({} as LoadResult, f.viewer);
    }
    const before = reloaded.manager.feedbackEvaluationVersion;
    if (managerKind === 'retained') expect(before).toBeGreaterThan(1);
    else expect(before).toBe(0);
    expect(f.socket.isConnected).toBe(true);
    f.socket.onFixedUpdatePost(0.02); await settleHandshake();
    expect(reloaded.manager.feedbackEvaluationVersion).toBe(before);
    expect(f.frames('resync_end')).toHaveLength(completed); // No pre-reload evaluation may authorize writes.
    reloaded.tick(); await settleHandshake();
    expect(reloaded.manager.feedbackEvaluationVersion).toBe(before + 1);
    expect(f.frames('resync_end')).toHaveLength(completed + 1); // A replacement needs exactly one fresh tick.
    expect(f.frames('data').map(frame => frame.signals)).toEqual([{ A: true }, { A: true }, { A: true }]);
    expect(f.socket.messages.filter(m => m.type === 'connect')).toHaveLength(1);
  });

  it('N1: completes within 2.5 seconds with one live and one permanently pending feedback binding, then resends late feedback', async () => {
    const f = realFeedbackFixture();
    const pendingNode = new Object3D(); pendingNode.name = 'Pending'; pendingNode.userData.realvirtual = { Sensor: {} };
    f.scene.add(pendingNode); f.registry.registerNode('Pending', pendingNode);
    const pendingSensor = new RVSensor(pendingNode, new AABB()); f.registry.register('Sensor', 'Pending', pendingSensor);
    f.store.register('B', '__iface__/B', false, 'PLCInputBool');
    f.manager.bind('pending', pendingNode, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
      signal: 'B', interfaceId: 'plc', direction: 'plcInput', enabled: true });
    f.socket.discoverySignals.B = false; f.socket.discoveryTypes.B = 'PLCInputBool';
    const start = Date.now(); const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false, B: false } }); f.tick(); f.tick();
    await settleHandshake();
    expect(f.manager.getBindingLiveness('sensor', 'SensorOccupied', '.')).toBe('live');
    expect(f.manager.getBindingLiveness('pending', 'SensorOccupied', '.')).toBe('pending');
    now.mockReturnValue(start + 2499); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toEqual([]);
    now.mockReturnValue(start + 2500); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1); // old code never starts this handshake
    expect(f.frames('resync_end')[0].complete).toBe(true);
    expect(f.frames('resync_begin')[0].manual).toBe(false);
    expect(f.frames('data').map(m => m.signals)).toEqual([{ A: true }]);
    expect(f.manager.getBindingLiveness('pending', 'SensorOccupied', '.')).toBe('pending');
    expect(f.manager.feedbackReconcileReady).toBe(false); // the collector's unresolved state is real
    f.store.registerSignalProvider({ interfaceId: 'plc', signal: 'B' }, true);
    f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(2);
    expect(f.frames('data').at(-1)?.signals).toEqual({ A: true, B: false });
  });

  it('N2: holds store-backed feedback while initial discovery is deferred by a rename', async () => {
    const f = realFeedbackFixture(true);
    f.store.register('Other', 'Other', false, 'PLCInputBool');
    f.store.beginRename('Other', 'Renamed');
    try {
      await f.socket.connect(settings); f.provider();
      expect(f.socket.discoveredSignals).toEqual([]); // applyDiscovery has really been deferred
      expect(f.store.get('A')).toBe(true);
      f.socket.deliver({ type: 'delta', signals: { A: false } });
      f.socket.onFixedUpdatePre(0.02);
      expect(f.store.get('A')).toBe(true); // old output-only shortcut commits false here
      expect(f.events).not.toContain('interface-signals-synced');
    } finally {
      f.store.endRename('Other', 'Renamed', 'abort');
    }
    expect(f.socket.discoveredSignals.map(s => s.name)).toContain('A');
    f.tick(); f.tick(); await settleHandshake();
    expect(f.store.get('A')).toBe(true);
    expect(f.frames('data').map(m => m.signals)).toEqual([{ A: true }]);
    expect(f.frames('resync_end')[0].complete).toBe(true);
  });

  it('waits through a tick before discovery and missing REST providers, then completes with the unchanged sensor level', async () => {
    const f = realFeedbackFixture(); f.socket.holdDiscovery = true;
    const connecting = f.socket.connect(settings);
    await vi.waitFor(() => expect(f.socket.messages.some(m => m.type === 'discover')).toBe(true));
    f.tick(); await settleHandshake(); // also drain an incorrectly started asynchronous handshake
    expect(f.frames('resync_begin')).toEqual([]);
    f.socket.discover(); await connecting;
    f.tick(); f.tick(); await settleHandshake();
    expect(f.manager.getBindingLiveness('sensor', 'SensorOccupied', '.')).toBe('pending');
    expect(f.frames('resync_end')).toEqual([]); // releasing now would seed the old false level
    f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } });
    f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('data').map(m => m.signals)).toEqual([{ A: true }]);
    expect(f.frames('resync_end')[0].complete).toBe(true);
  });

  it.each(['resync_ready', 'resync_result'] as const)('stops automatic retries after unsupported at %s until the connection changes', async type => {
    const f = realFeedbackFixture();
    await f.socket.connect(settings); f.provider();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    f.socket.holdReady = type === 'resync_ready';
    f.socket.holdResult = type === 'resync_result';
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_begin')).toHaveLength(1);
    expect(f.frames('resync_begin')[0].manual).toBe(false);
    f.socket.deliver({ type, requestId: f.frames('resync_begin')[0].requestId!, ok: false, reason: 'write-resync-unsupported' });
    await settleHandshake();
    expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1);
    f.socket.holdReady = f.socket.holdResult = false;
    for (const time of [1300, 6000, 11000, 16000]) {
      now.mockReturnValue(time); f.tick(); await settleHandshake();
    }
    expect(f.frames('resync_begin')).toHaveLength(1);
    expect(f.frames('resync_end')).toHaveLength(type === 'resync_result' ? 1 : 0);
    await f.socket.requestWriteResync('plc');
    expect(f.frames('resync_begin').map(frame => frame.manual)).toEqual([false, true]);
    f.socket.disconnect(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_begin').map(frame => frame.manual)).toEqual([false, true, false]);
  });

  it.each(['lease', 'interface'])('allows one new automatic attempt on a changed %s', async change => {
    const f = realFeedbackFixture();
    await f.socket.connect(settings); f.provider();
    f.socket.setWriteResyncInterfaces('sparkplug');
    f.socket.holdResult = true;
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1);
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!,
      ok: false, reason: 'write-resync-unsupported' });
    await settleHandshake();
    f.socket.holdResult = false;
    f.socket.setWriteResyncInterfaces('sparkplug');
    await f.socket.rediscover(); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_begin')).toHaveLength(1);
    if (change === 'lease') {
      f.socket.setDocumentLeaseGate(true, true, 'new');
      await vi.waitFor(() => expect(f.socket.messages.filter(m => m.type === 'discover')).toHaveLength(3));
      f.provider();
    } else {
      f.socket.setWriteResyncInterfaces('s7');
    }
    f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_begin').map(frame => frame.manual)).toEqual([false, false]);
    expect(f.frames('resync_end')).toHaveLength(2);
  });

  it('ignores a late unsupported result after the running interface changed', async () => {
    const f = realFeedbackFixture();
    await f.socket.connect(settings); f.provider();
    f.socket.holdResult = true;
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toHaveLength(1);
    f.socket.setWriteResyncInterfaces('s7');
    f.socket.holdResult = false;
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!,
      ok: false, reason: 'write-resync-unsupported' });
    await settleHandshake(); f.tick(); await settleHandshake();
    expect(f.frames('resync_begin').map(frame => frame.manual)).toEqual([false, false]);
  });

  it.each(['refused', 'timeout'] as const)('publishes sync once after an initial %s and automatically retries with backoff', async failure => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    let clockOffset = 0; const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
    f.socket.refuse = failure === 'refused'; f.socket.silent = failure === 'timeout';
    let timeout: (() => void) | undefined;
    if (failure === 'timeout') {
      const original = globalThis.setTimeout.bind(globalThis);
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: Parameters<typeof setTimeout>[0], delay?: number) => {
        if (delay === 10_000 && typeof handler === 'function') {
          const handle = original(() => {}, 60_000);
          timeout = () => { clearTimeout(handle); handler(); };
          return handle;
        }
        return original(handler, delay);
      }) as typeof setTimeout);
    }
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_begin')).toHaveLength(1));
    if (failure === 'timeout') { expect(timeout).toBeDefined(); timeout!(); }
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1));
    f.tick();
    expect(f.store.isInterfaceSynchronized(f.socket.id)).toBe(true); // real replay suppression is released
    expect(f.frames('resync_begin')).toHaveLength(1); // no retry every 60-Hz tick
    expect(f.frames('data')).toEqual([]);
    f.socket.refuse = false; f.socket.silent = false; clockOffset += 1000;
    f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('data')[0].signals).toEqual({ A: true });
    expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1);
  });

  it('waits for REST provenance for a mapped same-channel input and preserves its model level', async () => {
    const f = realFeedbackFixture(true); await f.socket.connect(settings);
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick(); await settleHandshake();
    expect(f.frames('resync_end')).toEqual([]);
    expect(f.store.get('A')).toBe(true);
    f.provider(); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.store.get('A')).toBe(true);
    expect(f.frames('data')[0].signals).toEqual({ A: true });
    expect(f.frames('resync_end')[0].complete).toBe(true);
  });

  it('keeps controller reads and replay progressing while feedback provenance is still pending', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings);
    f.socket.deliver({ type: 'delta', signals: { A: false, Output: true } }); f.tick(); f.tick();
    expect(f.store.get('Output')).toBe(true);
    expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1);
    expect(f.store.isInterfaceSynchronized(f.socket.id)).toBe(true);
    expect(f.frames('resync_end')).toEqual([]);
    f.provider(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('resync_end')[0].complete).toBe(true);
  });

  it('publishes sync after a gate change cancels the initial handshake, then reconciles automatically after rediscovery', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider(); f.socket.holdReady = true;
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_begin')).toHaveLength(1));
    f.socket.setDocumentLeaseGate(true, false, null);
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1));
    expect(f.frames('data')).toEqual([]);
    f.socket.holdReady = false; f.socket.setDocumentLeaseGate(true, true, 'L');
    f.tick(); expect(f.frames('resync_end')).toEqual([]);
    await vi.waitFor(() => expect(f.socket.messages.filter(m => m.type === 'discover')).toHaveLength(2));
    f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('data')[0].signals).toEqual({ A: true });
  });

  it('waits for the asynchronous resync_result before publishing sync', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider(); f.socket.holdResult = true;
    f.socket.deliver({ type: 'delta', signals: { A: false } });
    f.socket.onFixedUpdatePre(0.02);
    expect(f.frames('resync_begin')).toEqual([]); // discovery still needs its first binding evaluation
    f.manager.tick(0.02); // live feedback replaces the only buffered snapshot value
    expect(f.store.get('A')).toBe(true);
    expect(f.manager.getBindingLiveness('sensor', 'SensorOccupied', '.')).toBe('live');
    f.socket.onFixedUpdatePost(0.02);
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('data')[0].signals).toEqual({ A: true });
    expect(f.frames('resync_end')[0].complete).toBe(true);
    expect(f.events).not.toContain('interface-signals-synced');
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!, ok: true });
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1));
  });

  it('commits remaining controller outputs before completing a snapshot deferred for feedback evaluation', async () => {
    const f = realFeedbackFixture();
    f.socket.discoverySignals.Output = false; f.socket.discoveryTypes.Output = 'PLCOutputBool';
    await f.socket.connect(settings); f.provider(); f.socket.holdResult = true;
    f.socket.deliver({ type: 'delta', signals: { A: false, Output: true } });
    f.tick(); await settleHandshake();
    expect(f.store.get('Output')).toBe(false); // PRE waited for the binding evaluation
    expect(f.frames('resync_begin')).toEqual([]); // POST must still wait for the remaining snapshot
    expect(f.events).not.toContain('interface-signals-synced');
    f.tick();
    expect(f.store.get('Output')).toBe(true);
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.events).not.toContain('interface-signals-synced');
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!, ok: true });
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1));
  });

  it('reconciles a feedback binding becoming live again without a local signal change', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    await vi.waitFor(() => expect(f.events).toContain('interface-signals-synced'));
    f.store.setSignalProviderConnected({ interfaceId: 'plc' }, false); f.tick();
    f.store.setSignalProviderConnected({ interfaceId: 'plc' }, true); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(2));
    expect(f.frames('data').map(m => m.signals)).toEqual([{ A: true }, { A: true }]);
  });

  it('automatically resends an unchanged sensor after socket reconnect', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(1));
    f.socket.disconnect(); await f.socket.connect(settings);
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.events.filter(e => e === 'interface-signals-synced')).toHaveLength(2));
    expect(f.frames('data').map(m => m.signals)).toEqual([{ A: true }, { A: true }]);
  });

  it('N4: clears an interrupted initial handshake before reconnect discovery finishes', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider(); f.socket.holdResult = true;
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    f.socket.deliver({ type: 'closed', reason: 'Connection lost' }); await settleHandshake();
    expect(f.events).not.toContain('interface-signals-synced');
    f.socket.holdDiscovery = true;
    const connecting = f.socket.connect(settings);
    await vi.waitFor(() => expect(f.socket.messages.filter(m => m.type === 'discover')).toHaveLength(2));
    f.socket.deliver({ type: 'import_error', error: 'Discovery temporarily unavailable' });
    await connecting; // no new initial sync to clear the old in-flight flag
    const discovering = f.socket.rediscover();
    f.socket.holdResult = false;
    f.socket.discover(); await discovering;
    f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(2));
    expect(f.frames('resync_end')[1].complete).toBe(true);
  });

  it('automatically sends a change made behind the closed gate after the new discovery', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.events).toContain('interface-signals-synced'));
    f.socket.setDocumentLeaseGate(true, false, null);
    f.sensor.applyPhysicsResult(null);
    f.socket.onFixedUpdatePost(0.02);
    expect(f.frames('resync_end')).toHaveLength(1);
    f.socket.setDocumentLeaseGate(true, true, 'L'); f.tick();
    expect(f.frames('resync_end')).toHaveLength(1);
    await vi.waitFor(() => expect(f.socket.messages.filter(m => m.type === 'discover')).toHaveLength(2));
    f.tick(); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(2));
    expect(f.frames('data').at(-1)?.signals).toEqual({ A: false });
  });

  it('uses normal outgoing data for a gateway without writeReconcile', async () => {
    const f = realFeedbackFixture(); f.socket.capable = false; await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    expect(f.socket.messages).toContainEqual({ type: 'outgoing', signals: { A: true } });
    expect(f.frames('resync_begin')).toEqual([]);
    await expect(f.socket.requestWriteResync()).rejects.toThrow('unavailable');
  });

  it('marks an explicit resync incomplete until feedback providers are evaluated', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings);
    await f.socket.requestWriteResync();
    expect(f.frames('resync_end')[0].complete).toBe(false);
    f.provider(); f.tick(); f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick();
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(2));
    expect(f.frames('resync_end')[1].complete).toBe(true);
  });

  it('counts queued writes without feedback authority when the gate discards them', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings);
    f.manager.unbind('sensor', 'SensorOccupied', '.');
    connectWriteDrops.set({ count: 0 });
    f.store.set('A', true);
    f.socket.setDocumentLeaseGate(true, false, null);
    expect(connectWriteDrops.getSnapshot()).toMatchObject({ count: 1, cause: 'gate' });
    f.store.set('A', false); // queued during the closed gate
    f.socket.setDocumentLeaseGate(true, true, 'L');
    expect(connectWriteDrops.getSnapshot()).toMatchObject({ count: 2, cause: 'gate' });
  });

  it('does not collect all feedback levels for unrelated incoming output deltas', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.events).toContain('interface-signals-synced'));
    const collect = vi.spyOn(f.manager, 'collectFeedbackLevels'); // observe the real collector
    f.socket.deliver({ type: 'delta', signals: { PLCOutput: 42 } });
    expect(collect).not.toHaveBeenCalled();
    f.socket.deliver({ type: 'delta', signals: { A: false } });
    expect(collect).toHaveBeenCalledTimes(1); // a conflicting echo still checks authority
  });

  it('N5: accepts its own matching echo without collecting feedback levels', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider();
    f.socket.deliver({ type: 'delta', signals: { A: false } }); f.tick(); f.tick();
    await vi.waitFor(() => expect(f.events).toContain('interface-signals-synced'));
    const collect = vi.spyOn(f.manager, 'collectFeedbackLevels');
    f.socket.deliver({ type: 'delta', signals: { A: true } });
    expect(collect).not.toHaveBeenCalled();
    f.tick(); expect(f.store.get('A')).toBe(true);
  });
});

describe('connect.interfaceResyncWrites', () => {
  it.each([
    { interfaces: [], message: 'No input write resynchronization was triggered.' },
    { interfaces: ['plc'], message: 'Input write resynchronization triggered for supported interfaces only.' },
  ])('N3: reports the actual untargeted result $message', async reply => {
    const registry = new CommandRegistry();
    registry.register(createConnectCommandDescriptors().find(d => d.id === 'connect.interfaceResyncWrites')!);
    // Load the real lazy implementation before starting the socket's sync timer
    // and the short frame wait; cold module loading is not handshake latency.
    await registry.preload(['connect.interfaceResyncWrites']);
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider(); f.tick(); f.socket.holdResult = true;
    expect(registry.enabled('connect.interfaceResyncWrites', {}, f.viewer)).toBe(true);
    const pending = registry.execute('connect.interfaceResyncWrites', {}, { viewer: f.viewer, origin: 'mcp' });
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('resync_begin')[0]).toMatchObject({ manual: true });
    expect(f.frames('resync_begin')[0].interfaceId).toBeUndefined();
    expect(f.frames('data').map(frame => frame.signals)).toEqual([{ A: true }]);
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!, ok: true, ...reply });
    expect(await pending).toMatchObject({ ok: true, value: reply });
    expect(connectWriteResyncResults.getSnapshot()['*']).toBe(reply.message);
  });

  it('N3: reports an empty result honestly even when an older gateway omits its message', async () => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.socket.holdResult = true;
    const registry = new CommandRegistry();
    registry.register(createConnectCommandDescriptors().find(d => d.id === 'connect.interfaceResyncWrites')!);
    const pending = registry.execute('connect.interfaceResyncWrites', {}, { viewer: f.viewer, origin: 'ui' });
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!, ok: true, interfaces: [] });
    expect(await pending).toMatchObject({ ok: true, value: { interfaces: [], message: 'No input write resynchronization was triggered.' } });
  });

  it.each(['resync_ready', 'resync_result'] as const)('#18: translates unsupported write resync at %s', async type => {
    const socket = new Socket(); await socket.connect(settings); disposers.push(() => socket.dispose());
    socket.holdReady = type === 'resync_ready'; socket.holdResult = type === 'resync_result';
    const pending = socket.requestWriteResync().catch(error => error as Error);
    await vi.waitFor(() => expect(socket.messages.some(m => m.type === 'resync_request'
      && m.request.type === (type === 'resync_ready' ? 'resync_begin' : 'resync_end'))).toBe(true));
    const begin = socket.messages.find(m => m.type === 'resync_request' && m.request.type === 'resync_begin')!;
    if (begin.type !== 'resync_request') throw new Error('Expected handshake');
    socket.deliver({ type, requestId: begin.request.requestId!, ok: false, reason: 'write-resync-unsupported' });
    const result = await pending;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('No running interface supports input write resynchronization.');
  });

  it.each(['ui', 'mcp'] as const)('dispatches a targeted handshake through the registry for %s and waits without REST or file sync', async origin => {
    const f = realFeedbackFixture(); await f.socket.connect(settings); f.provider(); f.tick();
    const fetch = vi.fn(async () => new Response(JSON.stringify([{ id: 'plc', type: 'PlcSimAdvanced', enabled: true, signals: [] }]), { status: 200 }));
    vi.stubGlobal('fetch', fetch); await fetchInterfaces(); fetch.mockClear();
    const registry = new CommandRegistry();
    registry.register(createConnectCommandDescriptors().find(d => d.id === 'connect.interfaceResyncWrites')!);
    f.socket.holdResult = true;
    let done = false;
    const pending = registry.execute('connect.interfaceResyncWrites', { interfaceId: 'plc' }, { viewer: f.viewer, origin }).then(result => { done = true; return result; });
    await vi.waitFor(() => expect(f.frames('resync_end')).toHaveLength(1));
    expect(f.frames('resync_begin')[0].interfaceId).toBe('plc');
    expect(f.frames('resync_begin')[0].manual).toBe(true);
    expect(f.frames('data')[0].signals).toEqual({ A: true });
    expect(done).toBe(false);
    f.socket.deliver({ type: 'resync_result', requestId: f.frames('resync_end')[0].requestId!, ok: true, interfaces: ['plc'] });
    expect(await pending).toMatchObject({ ok: true, value: { interfaces: ['plc'], message: 'Input write resynchronization triggered for: plc.' } });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('reports the handshake timeout without sending values', async () => {
    const socket = new Socket(); await socket.connect(settings); socket.silent = true;
    const realTimeout = globalThis.setTimeout.bind(globalThis);
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: Parameters<typeof setTimeout>[0], delay?: number) =>
      realTimeout(handler, delay === 10_000 ? 0 : delay)) as typeof setTimeout);
    try {
      await expect(socket.requestWriteResync()).rejects.toThrow('timed out');
      expect(socket.messages.filter(m => m.type === 'resync_request').map(m => m.request.type)).toEqual(['resync_begin']);
    } finally { timer.mockRestore(); socket.dispose(); }
  });
  it('keeps unchanged feedback available across a gate change and reconnect', async () => {
    const socket = new Socket(); await socket.connect(settings); socket.levels.set('A', true);
    socket.setDocumentLeaseGate(true, false, null);
    await expect(socket.requestWriteResync()).rejects.toThrow('unavailable');
    socket.setDocumentLeaseGate(true, true, 'lease');
    await socket.requestWriteResync();
    socket.disconnect(); await socket.connect(settings); await socket.requestWriteResync();
    const writes = socket.messages.filter(m => m.type === 'resync_request' && m.request.type === 'data');
    expect(writes).toHaveLength(2);
    expect(writes.every(m => m.type === 'resync_request' && m.request.signals?.A === true)).toBe(true);
    socket.dispose();
  });
  it('uses the registered model stream, waits for completion, and refuses an unavailable stream', async () => {
    const viewer = {} as RVViewer;
    const registry = new CommandRegistry();
    registry.register(createConnectCommandDescriptors().find(d => d.id === 'connect.interfaceResyncWrites')!);
    await registry.preload(['connect.interfaceResyncWrites']);
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute('connect.interfaceResyncWrites', {}, { viewer, origin })).toMatchObject({ ok: false, reason: 'CONNECT write reconciliation is unavailable.' });
    }
    let finish!: () => void;
    let called = false;
    setConnectWriteResyncTransport(viewer, {
      writeResyncAvailable: true,
      requestWriteResync: () => { called = true; return new Promise<ConnectWriteResyncResult>(resolve => { finish = () => resolve({ interfaces: ['plc'] }); }); },
    });
    let completed = false;
    const pending = registry.execute('connect.interfaceResyncWrites', {}, { viewer, origin: 'mcp' }).then(result => { completed = true; return result; });
    await vi.waitFor(() => expect(called).toBe(true)); expect(completed).toBe(false);
    finish(); expect(await pending).toMatchObject({ ok: true, value: { interfaces: ['plc'], message: 'Input write resynchronization triggered for: plc.' } }); expect(completed).toBe(true);
  });
  it('batches full levels by 500 and restricts a targeted request to ready.signals', async () => {
    const socket = new Socket(); await socket.connect(settings);
    for (let index = 0; index < 1001; index++) socket.levels.set(`S${index}`, index);
    socket.levels.set('A', true);
    await socket.requestWriteResync();
    const data = socket.messages.filter(m => m.type === 'resync_request' && m.request.type === 'data');
    expect(data.map(m => m.type === 'resync_request' ? Object.keys(m.request.signals ?? {}).length : 0)).toEqual([500, 500, 2]);
    socket.messages.length = 0;
    await socket.requestWriteResync('plc');
    const targeted = socket.messages.filter(m => m.type === 'resync_request' && m.request.type === 'data');
    expect(targeted).toHaveLength(1);
    expect(targeted[0].type === 'resync_request' && targeted[0].request.signals).toEqual({ A: true });
    socket.dispose();
  });
  it('is a signal runtime command without macro or history metadata', () => {
    const command = createConnectCommandDescriptors().find(d => d.id === 'connect.interfaceResyncWrites')!;
    expect(commandClassOf(command)).toBe('signal');
    expect(command.scope).toBe('none'); expect(command.readOnly).toBe(false);
    expect(command.macro).not.toBe(true); expect(command.undoLabel).toBeUndefined();
  });
  it('performs a targeted empty handshake and waits for the result', async () => {
    const socket = new Socket(); await socket.connect(settings);
    await socket.requestWriteResync('plc');
    const frames = socket.messages.filter(m => m.type === 'resync_request');
    expect(frames.map(m => m.request.type)).toEqual(['resync_begin', 'resync_end']);
    expect(frames[0].request.interfaceId).toBe('plc');
    socket.dispose();
  });
  it('sends no values or end after refusal and rejects unsupported gateways', async () => {
    const socket = new Socket(); socket.refuse = true; await socket.connect(settings);
    await expect(socket.requestWriteResync('missing')).rejects.toThrow('lease');
    expect(socket.messages.filter(m => m.type === 'resync_request').map(m => m.request.type)).toEqual(['resync_begin']);
    socket.dispose();
    const old = new Socket(); old.capable = false; await old.connect(settings);
    await expect(old.requestWriteResync()).rejects.toThrow('unavailable');
    old.dispose();
  });
});
