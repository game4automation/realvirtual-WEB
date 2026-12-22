// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MqttInterface } from '../src/interfaces/mqtt-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { CONNECTION_CANCELLED } from '../src/interfaces/connect-attempt';

const mqtt = vi.hoisted(() => ({ connectAsync: vi.fn() }));
vi.mock('mqtt', () => mqtt);

type Handler = (...args: unknown[]) => void;
class FakeMqtt {
  connected = true;
  private handlers = new Map<string, Handler[]>();
  on(event: string, cb: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]); return this;
  }
  off = vi.fn((event: string, cb: Handler): this => {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter(handler => handler !== cb)); return this;
  });
  removeAllListeners = vi.fn(() => { this.handlers.clear(); return this; });
  end = vi.fn(() => { this.connected = false; return this; });
  publish = vi.fn();
  subscribe = vi.fn((_topic: string, _opts: { qos: number }, cb?: (error: Error | null) => void): this => {
    cb?.(null); return this;
  });
  listeners(event = 'message'): Handler[] { return [...(this.handlers.get(event) ?? [])]; }
  listenerCount(event = 'message'): number { return this.listeners(event).length; }
  message(topic: string, text: string): void {
    for (const handler of this.listeners()) handler(topic, new TextEncoder().encode(text));
  }
}

class TestMqtt extends MqttInterface {
  protected override discoveryTimeoutMs = 50;
  discover(): Promise<SignalDescriptor[]> { return this.doDiscoverSignals(); }
}

const interfaces: TestMqtt[] = [];
const clients: FakeMqtt[] = [];
const settings = { ...INTERFACE_DEFAULTS, autoConnect: false, mqttBrokerUrl: 'ws://broker', mqttTopicPrefix: 'a/' };
beforeEach(async () => {
  await import('mqtt');
  vi.useFakeTimers();
  clients.length = 0;
  mqtt.connectAsync.mockReset().mockImplementation(async () => {
    const client = new FakeMqtt(); clients.push(client); return client;
  });
});
afterEach(() => {
  for (const iface of interfaces.splice(0)) iface.dispose();
  vi.restoreAllMocks(); vi.useRealTimers();
});

function harness() {
  const iface = new TestMqtt();
  interfaces.push(iface);
  const store = new SignalStore();
  const emit = vi.fn();
  iface.onModelLoaded({} as never, { signalStore: store, emit, setConnectionState: vi.fn() } as unknown as RVViewer);
  const tick = () => { iface.onFixedUpdatePre(1 / 60); iface.onFixedUpdatePost(1 / 60); };
  async function start() {
    const pending = iface.connect(settings);
    await vi.dynamicImportSettled();
    const client = clients.at(-1)!;
    expect(iface.isConnected).toBe(true);
    expect(client.listenerCount()).toBe(2); // One permanent listener and one discovery listener.
    return { pending, client };
  }
  async function complete(pending: Promise<unknown>) {
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    tick();
  }
  return { iface, store, emit, tick, start, complete };
}

function bookkeeping(iface: MqttInterface) {
  const state = iface as unknown as {
    topicToSignalMap: Map<string, string>; signalToTopicMap: Map<string, string>; signalTypes: Map<string, string>;
  };
  return {
    topics: [...state.topicToSignalMap], signals: [...state.signalToTopicMap], types: [...state.signalTypes],
    catalog: iface.discoveredSignals.map(signal => ({ ...signal })),
  };
}

describe('MQTT discovery operation cleanup', () => {
  it('removes only the discovery listener, keeps live updates and leaves a successful connection open', async () => {
    const h = harness();
    const a = await h.start();
    const permanent = a.client.listeners()[0];
    a.client.message('a/out/Level', 'true');
    await h.complete(a.pending);
    expect(a.client.listeners()).toEqual([permanent]);
    expect(a.client.off).toHaveBeenCalledTimes(1);
    expect(a.client.removeAllListeners).not.toHaveBeenCalled();
    expect(a.client.end).not.toHaveBeenCalled();
    expect(h.iface.isConnected).toBe(true);
    expect(h.store.get('Level')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    a.client.message('a/out/Level', 'false');
    expect(h.store.get('Level')).toBe(true);
    h.tick();
    expect(h.store.get('Level')).toBe(false);
    for (let i = 0; i < 3; i++) {
      const pending = h.iface.rediscover();
      expect(a.client.listenerCount()).toBe(2);
      a.client.message('a/out/Level', 'true');
      await h.complete(pending);
      expect(a.client.listeners()).toEqual([permanent]);
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(a.client.end).not.toHaveBeenCalled();
  });

  it('shares the initial discovery promise with adapter calls and public rediscovery (one listener and timer)', async () => {
    const h = harness();
    const a = await h.start();
    const first = h.iface.discover();
    const second = h.iface.discover();
    const rediscovery = h.iface.rediscover();
    expect(first).toBe(second);
    expect(a.client.listenerCount()).toBe(2);
    expect(a.client.subscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    a.client.message('a/out/Only', '12');
    await h.complete(a.pending);
    expect(await first).toEqual([{ name: 'Only', type: 'int', direction: 'output', initialValue: 12 }]);
    expect(await rediscovery).toEqual(await first);
    expect(a.client.listenerCount()).toBe(1);
    expect(h.iface.discoveredSignals.map(signal => signal.name)).toEqual(['Only']);
    expect(a.client.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['initial', 'rediscover'] as const)('rejects %s discovery immediately on dispose and leaves no timer callback', async phase => {
    const h = harness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = await h.start();
    let pending: Promise<unknown> = a.pending;
    if (phase === 'rediscover') {
      a.client.message('a/out/Level', 'true');
      await h.complete(a.pending);
      pending = h.iface.rediscover();
    }
    const discovery = h.iface.discover();
    const shared = h.iface.discover();
    expect(shared).toBe(discovery);
    const cancelled = expect(discovery).rejects.toThrow(CONNECTION_CANCELLED);
    const sharedCancelled = expect(shared).rejects.toThrow(CONNECTION_CANCELLED);
    const rediscoveryCancelled = expect(h.iface.rediscover()).rejects.toThrow(CONNECTION_CANCELLED);
    const settled = phase === 'initial'
      ? expect(pending).resolves.toBeUndefined()
      : expect(pending).rejects.toThrow(CONNECTION_CANCELLED);
    a.client.message('a/out/Stale', '23');
    h.iface.dispose();
    expect(a.client.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // Every discovery participant rejects on cancellation; public connect separately catches
    // discovery failures and resolves void without warning for an obsolete connection.
    await Promise.all([cancelled, sharedCancelled, rediscoveryCancelled, settled]);
    const afterDispose = bookkeeping(h.iface);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bookkeeping(h.iface)).toEqual(afterDispose);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['initial', 'rediscover'] as const)('cancels A %s synchronously when B starts, and stale A callbacks cannot change B', async phase => {
    const h = harness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const a = await h.start();
    let pendingA: Promise<unknown> = a.pending;
    if (phase === 'rediscover') {
      a.client.message('a/out/Old', 'true');
      await h.complete(a.pending);
      pendingA = h.iface.rediscover();
    }
    const discoveryA = h.iface.discover();
    const cancelledA = expect(discoveryA).rejects.toThrow(CONNECTION_CANCELLED);
    const rediscoveryCancelledA = expect(h.iface.rediscover()).rejects.toThrow(CONNECTION_CANCELLED);
    const settledA = phase === 'initial'
      ? expect(pendingA).resolves.toBeUndefined()
      : expect(pendingA).rejects.toThrow(CONNECTION_CANCELLED);
    a.client.message('a/out/Old', '41');
    const oldHandlers = a.client.listeners();
    const oldTimeouts = timers.mock.calls.filter(([, delay]) => delay === 50).map(([callback]) => callback);
    const pendingB = h.iface.connect({ ...settings, mqttTopicPrefix: 'b/' });
    expect(a.client.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0); // B has not completed the asynchronous mqtt import yet.
    await Promise.all([cancelledA, rediscoveryCancelledA, settledA]);
    await vi.dynamicImportSettled();
    const b = clients[1];
    expect(b.listenerCount()).toBe(2);
    b.message('b/out/New', 'scanner');
    const whileBCollects = bookkeeping(h.iface);
    for (const handler of oldHandlers) handler('a/out/Poison', new TextEncoder().encode('99'));
    for (const callback of oldTimeouts) if (typeof callback === 'function') callback();
    expect(bookkeeping(h.iface)).toEqual(whileBCollects);
    expect(b.listenerCount()).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    await h.complete(pendingB);
    const afterB = bookkeeping(h.iface);
    expect(afterB.topics).toEqual([['b/out/New', 'New']]);
    expect(afterB.signals).toEqual([['New', 'b/out/New']]);
    expect(afterB.types).toEqual([['New', 'text']]);
    expect(afterB.catalog).toEqual([{ name: 'New', type: 'text', direction: 'output', initialValue: 'scanner' }]);
    expect(h.store.get('New')).toBe('scanner');
    for (const handler of oldHandlers) handler('a/out/Poison', new TextEncoder().encode('99'));
    for (const callback of oldTimeouts) if (typeof callback === 'function') callback();
    expect(bookkeeping(h.iface)).toEqual(afterB);
    expect(b.listenerCount()).toBe(1);
    expect(b.end).not.toHaveBeenCalled();
    expect(h.iface.isConnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('propagates a real rediscovery failure while public connect catches discovery failures', async () => {
    const h = harness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = await h.start();
    a.client.message('a/out/Level', 'true');
    await h.complete(a.pending);
    a.client.subscribe.mockImplementationOnce(() => { throw new Error('subscribe failed'); });
    await expect(h.iface.rediscover()).rejects.toThrow('subscribe failed');
    expect(a.client.listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    mqtt.connectAsync.mockImplementationOnce(async () => {
      const client = new FakeMqtt();
      client.subscribe.mockImplementationOnce(() => { throw new Error('subscribe failed'); });
      clients.push(client); return client;
    });
    await expect(h.iface.connect(settings)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[mqtt] Signal discovery failed:', expect.any(Error));
    expect(h.iface.isConnected).toBe(true);
    expect(clients[1].listenerCount()).toBe(1);
    expect(clients[1].end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
