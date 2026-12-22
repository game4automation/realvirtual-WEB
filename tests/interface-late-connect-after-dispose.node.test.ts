// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import { MqttInterface } from '../src/interfaces/mqtt-interface';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import { TwinCatHmiInterface, type TcHmiRequest } from '../src/interfaces/twincat-hmi-interface';
import { CtrlXInterface } from '../src/interfaces/ctrlx-interface';
import { SyntheticLoadInterface } from '../src/interfaces/synthetic-load-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { SignalTransport, type TransportInboundMessage, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import { announceLoopProbe, stopSignalChain } from '../src/interfaces/signal-chain-session';

const mqtt = vi.hoisted(() => ({ connectAsync: vi.fn() }));
vi.mock('mqtt', () => mqtt);

const settings = { ...INTERFACE_DEFAULTS, autoConnect: false, mqttBrokerUrl: 'ws://broker', mqttTopicPrefix: '', wsAddress: 'localhost' };
const noDiscovery = async (): Promise<SignalDescriptor[]> => [];

class TestMqtt extends MqttInterface { protected override doDiscoverSignals = noDiscovery; }
class TestWs extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  constructor(private readonly ports: FakePort[]) { super(); }
  protected override createPort(): TransportPort {
    const port = new FakePort();
    this.ports.push(port);
    return port;
  }
  protected override doDiscoverSignals = noDiscovery;
}
class TestCtrlX extends CtrlXInterface {
  protected override writeRuntime = writeRuntime;
  constructor(private readonly ports: FakePort[]) { super(); }
  protected override createPort(): TransportPort {
    const port = new FakePort();
    this.ports.push(port);
    return port;
  }
  protected override doDiscoverSignals = noDiscovery;
}
class TestTwinCat extends TwinCatHmiInterface { protected override doDiscoverSignals = noDiscovery; }

interface Resource {
  close: ReturnType<typeof vi.fn>;
  complete(): void;
  refuse(): void;
  oldEvents(): void;
  liveMessage(): void;
  capture(): void;
}

class FakeMqtt implements Resource {
  connected = true;
  close = vi.fn(() => { this.connected = false; return this; });
  end = this.close;
  publish = vi.fn();
  subscribe = vi.fn();
  // Retain callbacks deliberately: queued events may outlive listener removal.
  removeAllListeners = vi.fn(() => this);
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  private resolve!: (client: FakeMqtt) => void;
  private reject!: (error: Error) => void;
  promise = new Promise<FakeMqtt>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
  on(event: string, cb: (...args: unknown[]) => void): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
    return this;
  }
  off(event: string, cb: (...args: unknown[]) => void): this {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter(handler => handler !== cb));
    return this;
  }
  complete(): void { this.resolve(this); }
  refuse(): void { this.reject(new Error('refused')); }
  capture(): void {}
  liveMessage(): void {
    for (const cb of this.handlers.get('message') ?? []) cb('out/late', new TextEncoder().encode('42'));
  }
  oldEvents(): void {
    this.liveMessage();
    for (const cb of this.handlers.get('error') ?? []) cb(new Error('old error'));
    for (const cb of this.handlers.get('close') ?? []) cb();
  }
}

class FakePort implements TransportPort, Resource {
  close = vi.fn();
  terminate = this.close;
  postMessage = vi.fn<(msg: TransportInboundMessage) => void>();
  private handler: ((msg: TransportOutboundMessage) => void) | null = null;
  onMessage(cb: (msg: TransportOutboundMessage) => void): void { this.handler = cb; }
  complete(): void { this.handler?.({ type: 'open' }); }
  refuse(): void { this.handler?.({ type: 'closed', reason: 'refused' }); }
  capture(): void {}
  liveMessage(): void { this.handler?.({ type: 'delta', signals: { late: 42 } }); }
  error(): void { this.handler?.({ type: 'error', error: 'pre-open error' }); }
  oldEvents(): void {
    this.complete();
    this.liveMessage();
    this.handler?.({ type: 'error', error: 'old error' });
    this.handler?.({ type: 'closed', reason: 'old close' });
  }
}

class FakeSocket implements Resource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  close = vi.fn(() => { this.readyState = FakeSocket.CLOSED; });
  send = vi.fn();
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  private queued!: Pick<FakeSocket, 'onopen' | 'onclose' | 'onerror' | 'onmessage'>;
  capture(): void {
    this.queued = { onopen: this.onopen, onclose: this.onclose, onerror: this.onerror, onmessage: this.onmessage };
  }
  complete(): void { this.readyState = FakeSocket.OPEN; this.queued.onopen?.(); }
  refuse(): void { this.queued.onclose?.({ code: 1006, reason: 'refused' }); }
  liveMessage(): void {
    this.queued.onmessage?.({ data: JSON.stringify({ requestType: 'Subscription', id: 7, commands: [{ symbol: 'late', readValue: 42 }] }) });
  }
  oldEvents(): void {
    this.liveMessage();
    this.queued.onmessage?.({ data: 'invalid JSON from old socket' });
    this.queued.onerror?.();
    this.queued.onclose?.({ code: 1006, reason: 'old close' });
  }
}

const interfaces: BaseIndustrialInterface[] = [];
beforeEach(async () => {
  await import('mqtt');
  vi.useFakeTimers();
  mqtt.connectAsync.mockReset();
});
afterEach(() => {
  for (const iface of interfaces.splice(0)) iface.dispose();
  stopSignalChain('test cleanup');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function harness(kind: string) {
  const resources: Resource[] = [];
  let iface: BaseIndustrialInterface;
  if (kind === 'mqtt') {
    iface = new TestMqtt();
    mqtt.connectAsync.mockImplementation(() => {
      const client = new FakeMqtt();
      resources.push(client);
      return client.promise;
    });
  } else if (kind === 'twincat-hmi') {
    iface = new TestTwinCat();
    vi.stubGlobal('WebSocket', class extends FakeSocket {
      constructor() { super(); resources.push(this); }
    });
  } else {
    const ports = resources as FakePort[];
    iface = kind === 'ctrlx' ? new TestCtrlX(ports) : new TestWs(ports);
  }
  interfaces.push(iface);
  const incoming = vi.spyOn(iface as unknown as { bufferIncoming(values: unknown): void }, 'bufferIncoming');
  const errors = vi.spyOn(iface as unknown as { onProtocolError(error: string): void }, 'onProtocolError');
  // Match a current subscription so an unguarded old TwinCAT message would write.
  const prepareIncoming = () => {
    if (kind === 'twincat-hmi') (iface as unknown as { subscriptionIdSet: Set<number> }).subscriptionIdSet.add(7);
  };
  function assertCurrent(resource: Resource) {
    prepareIncoming();
    incoming.mockClear();
    resource.liveMessage();
    expect(incoming).toHaveBeenCalledExactlyOnceWith({ late: 42 });
    (iface as unknown as { sendSignals(values: Record<string, number>): void }).sendSignals({ command: 9 });
    if (resource instanceof FakeMqtt) expect(resource.publish).toHaveBeenCalledWith('command', '9', expect.anything(), expect.any(Function));
    else if (resource instanceof FakePort) expect(resource.postMessage).toHaveBeenCalledWith({ type: 'outgoing', signals: { command: 9 } });
    else expect((resource as FakeSocket).send).toHaveBeenCalled();
  }
  async function start(direct = false) {
    const count = resources.length;
    const promise = direct
      ? (iface as unknown as { doConnect(s: typeof settings): Promise<void> }).doConnect(settings)
      : iface.connect(settings);
    // Observe immediately, including expected refusals, to avoid unhandled rejections.
    const outcome = promise.then(() => 'resolved', (error: Error) => error.message);
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(resources).toHaveLength(count + 1), { interval: 1 });
    const resource = resources[count];
    resource.capture();
    return { promise, outcome, resource };
  }
  async function reconnect() {
    iface.disconnect();
    const next = await start();
    next.resource.complete();
    await next.promise;
    expect(iface.isConnected).toBe(true);
    expect(next.resource.close).not.toHaveBeenCalled();
    assertCurrent(next.resource);
  }
  return { iface, resources, incoming, errors, prepareIncoming, assertCurrent, start, reconnect };
}

describe.each(['mqtt', 'websocket-realtime', 'twincat-hmi', 'ctrlx'])('%s attempt ownership', kind => {
  it('does not create or retain a resource when disposed immediately, and reconnects', async () => {
    const h = harness(kind);
    const promise = h.iface.connect(settings);
    for (const resource of h.resources) resource.capture();
    h.iface.dispose();
    await promise;
    await vi.dynamicImportSettled();
    for (const resource of h.resources) {
      resource.complete();
      resource.oldEvents();
      expect(resource.close).toHaveBeenCalled();
    }
    expect(h.iface.connectionState).toBe('disconnected');
    expect(h.incoming).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await h.reconnect();
  });

  it.each(['dispose', 'disconnect'] as const)('%s settles a pending handshake before the resource completes', async action => {
    const h = harness(kind);
    const a = await h.start();
    h.iface[action]();
    expect(await a.outcome).toBe('resolved'); // Public connect silently ignores stale failures.
    expect(vi.getTimerCount()).toBe(0);
    a.resource.complete();
    await Promise.resolve();
    await Promise.resolve();
    expect(a.resource.close).toHaveBeenCalled();
    if (kind === 'mqtt') expect(a.resource.close).toHaveBeenCalledWith(true);
    h.prepareIncoming();
    a.resource.oldEvents();
    expect(h.iface.connectionState).toBe('disconnected');
    expect(h.incoming).not.toHaveBeenCalled();
    expect(h.errors).not.toHaveBeenCalled();
    await h.reconnect();
  });

  it('rejects the adapter handshake itself on dispose before late completion', async () => {
    const h = harness(kind);
    const a = await h.start(true);
    h.iface.dispose();
    expect(await a.outcome).toContain('cancelled');
    expect(vi.getTimerCount()).toBe(0);
    a.resource.complete();
    await Promise.resolve();
    await Promise.resolve();
    expect(a.resource.close).toHaveBeenCalled();
    await h.reconnect();
  });

  it.each(['A then B', 'B then A'])('only adopts B when completion order is %s', async order => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const h = harness(kind);
    const a = await h.start();
    const oldTimeouts = timers.mock.calls.filter(([, delay]) => delay === 5000).map(([callback]) => callback);
    const b = await h.start();
    expect(await a.outcome).toBe('resolved');
    if (order === 'A then B') {
      a.resource.complete();
      await Promise.resolve();
      expect(h.iface.connectionState).toBe('connecting');
    }
    b.resource.complete();
    await b.promise;
    if (order === 'B then A') a.resource.complete();
    await Promise.resolve();
    await Promise.resolve();
    h.prepareIncoming();
    a.resource.oldEvents();
    for (const callback of oldTimeouts) if (typeof callback === 'function') callback();
    expect(a.resource.close).toHaveBeenCalled();
    expect(b.resource.close).not.toHaveBeenCalled();
    expect(h.iface.isConnected).toBe(true);
    expect(h.incoming).not.toHaveBeenCalled();
    expect(h.errors).not.toHaveBeenCalled();
    h.assertCurrent(b.resource);
    await h.reconnect();
  });

  it('ignores callbacks and queued timeouts from an established A after B succeeds', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const h = harness(kind);
    const a = await h.start();
    const oldTimeouts = timers.mock.calls.filter(([, delay]) => delay === 5000).map(([callback]) => callback);
    a.resource.complete();
    await a.promise;
    const b = await h.start();
    b.resource.complete();
    await b.promise;
    h.prepareIncoming();
    a.resource.oldEvents();
    for (const callback of oldTimeouts) if (typeof callback === 'function') callback();
    expect(a.resource.close).toHaveBeenCalled();
    expect(b.resource.close).not.toHaveBeenCalled();
    expect(h.iface.isConnected).toBe(true);
    expect(h.incoming).not.toHaveBeenCalled();
    expect(h.errors).not.toHaveBeenCalled();
    h.assertCurrent(b.resource);
    await h.reconnect();
  });

  it('ignores a late refusal from pending A after B succeeds', async () => {
    const h = harness(kind);
    const a = await h.start();
    const b = await h.start();
    b.resource.complete();
    await b.promise;
    a.resource.refuse();
    expect(await a.outcome).toBe('resolved');
    await Promise.resolve();
    expect(h.iface.isConnected).toBe(true);
    expect(b.resource.close).not.toHaveBeenCalled();
    expect(h.errors).not.toHaveBeenCalled();
    h.assertCurrent(b.resource);
    await h.reconnect();
  });

  it('rejects a refused handshake, then reconnects', async () => {
    const h = harness(kind);
    const a = await h.start();
    a.resource.refuse();
    expect(await a.outcome).toContain('refused');
    expect(h.iface.connectionState).toBe('error');
    await h.reconnect();
  });
});

describe.each(['websocket-realtime', 'twincat-hmi'])('%s handshake failures', kind => {
  it('rejects a pre-open error without waiting for close and releases the resource', async () => {
    const h = harness(kind);
    const a = await h.start();
    if (a.resource instanceof FakeSocket) a.resource.onerror?.();
    if (a.resource instanceof FakePort) {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      a.resource.error();
    }
    expect(await a.outcome).toMatch(/failed|pre-open error/);
    expect(a.resource.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await h.reconnect();
  });

  it('times out only its own resource and reconnects', async () => {
    const h = harness(kind);
    const a = await h.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await a.outcome).toContain('timed out');
    expect(a.resource.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await h.reconnect();
  });
});

it('clears an active signal-chain hook on disconnect so reconnect writes reach B', async () => {
  const h = harness('websocket-realtime');
  h.iface.setProviderProvenanceEnabled(false);
  const a = await h.start();
  a.resource.complete();
  await a.promise;
  announceLoopProbe({ type: 'loop_probe', state: 'started', probeId: 'reconnect', outSignal: 'feedback', inSignal: 'command' });
  expect((a.resource as FakePort).postMessage).toHaveBeenCalledWith({ type: 'loop_probe', probe: expect.objectContaining({ probeId: 'reconnect' }) });
  h.assertCurrent(a.resource);

  h.iface.disconnect();
  expect((h.iface as unknown as { signalChain: unknown }).signalChain).toBeNull();
  const b = await h.start();
  b.resource.complete();
  await b.promise;
  (a.resource as FakePort).postMessage.mockClear();
  h.assertCurrent(b.resource);
  expect((a.resource as FakePort).postMessage).not.toHaveBeenCalled();
});

it.each(['discovery response', 'pending subscription', 'subscription response'] as const)(
  'stops TwinCAT discovery owned by A at %s when B starts', async phase => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal('WebSocket', class extends FakeSocket {
      constructor() { super(); sockets.push(this); }
    });
    const iface = new TwinCatHmiInterface();
    interfaces.push(iface);
    const requestAt = (socket: FakeSocket, index: number): TcHmiRequest => JSON.parse(socket.send.mock.calls[index][0] as string);
    const reply = (socket: FakeSocket, request: TcHmiRequest, readValue?: unknown) => socket.onmessage?.({ data: JSON.stringify({
      requestType: request.requestType, id: request.id,
      commands: [{ symbol: request.commands[0].symbol, readValue }],
    }) });

    const a = iface.connect(settings);
    sockets[0].capture();
    sockets[0].complete();
    await vi.waitFor(() => expect(sockets[0].send).toHaveBeenCalledTimes(1));
    reply(sockets[0], requestAt(sockets[0], 0), { 'A.first': { type: 'STRING' }, 'A.second': { type: 'STRING' } });
    if (phase !== 'discovery response') {
      await vi.waitFor(() => expect(sockets[0].send).toHaveBeenCalledTimes(2));
      if (phase === 'subscription response') reply(sockets[0], requestAt(sockets[0], 1));
    }

    const b = iface.connect(settings);
    sockets[1].capture();
    sockets[1].complete();
    await vi.waitFor(() => expect(sockets[1].send).toHaveBeenCalled());
    await a;
    expect(sockets[0].send).toHaveBeenCalledTimes(phase === 'discovery response' ? 1 : 2);
    expect(sockets[1].send).toHaveBeenCalledTimes(1);
    expect(requestAt(sockets[1], 0).commands[0].symbol).toBe('ListSymbols');
    reply(sockets[1], requestAt(sockets[1], 0), { 'B.only': { type: 'BOOL' } });
    await vi.waitFor(() => expect(sockets[1].send).toHaveBeenCalledTimes(2));
    const subscription = requestAt(sockets[1], 1);
    expect(subscription.requestType).toBe('Subscription');
    expect(subscription.commands[0].symbol).toBe('B.only');
    reply(sockets[1], subscription);
    await b;

    const bookkeeping = iface as unknown as { subscriptionIds: Map<string, number>; subscriptionIdSet: Set<number>; textNames: Set<string>; pendingRequests: Map<number, unknown> };
    expect([...bookkeeping.subscriptionIds]).toEqual([['B.only', subscription.id]]);
    expect([...bookkeeping.subscriptionIdSet]).toEqual([subscription.id]);
    expect(bookkeeping.textNames.size).toBe(0);
    expect(bookkeeping.pendingRequests.size).toBe(0);
    expect(iface.discoveredSignals.map(signal => signal.name)).toEqual(['B.only']);
  },
);

it('creates a replacement socket on visibilitychange after network close with autoConnect disabled', async () => {
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  const sockets: WebSocketLike[] = [];
  class InThreadWs extends TestWs {
    protected override createPort(): TransportPort {
      let receive: (msg: TransportOutboundMessage) => void = () => {};
      const transport = new SignalTransport({
        createSocket: () => {
          const socket: WebSocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
            send: vi.fn(), close: vi.fn() };
          sockets.push(socket);
          return socket;
        },
        post: msg => receive(msg),
      });
      return {
        postMessage: msg => transport.handleInbound(msg),
        onMessage: cb => { receive = cb; },
        terminate: () => transport.handleInbound({ type: 'disconnect' }),
      };
    }
  }
  const iface = new InThreadWs([]);
  interfaces.push(iface);
  const connected = iface.connect(settings);
  sockets[0].readyState = 1;
  sockets[0].onopen?.({});
  await connected;
  sockets[0].readyState = 3;
  sockets[0].onclose?.({ code: 1006, reason: 'network close' });
  expect(iface.isConnected).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sockets).toHaveLength(1);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(sockets).toHaveLength(2);
});

it('cancels WebSocket Realtime while its runtime is loading, before a port exists', async () => {
  const ports: FakePort[] = [];
  class LazyWs extends WebSocketRealtimeInterface {
    protected override createPort(): TransportPort {
      const port = new FakePort();
      ports.push(port);
      return port;
    }
    protected override doDiscoverSignals = noDiscovery;
  }
  const iface = new LazyWs();
  interfaces.push(iface);
  const connecting = (iface as unknown as { doConnect(s: typeof settings): Promise<void> }).doConnect(settings);
  const cancelled = expect(connecting).rejects.toThrow('cancelled');
  iface.dispose();
  await cancelled;
  await vi.dynamicImportSettled();
  expect(ports).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  const reconnecting = iface.connect(settings);
  await vi.dynamicImportSettled();
  expect(ports).toHaveLength(1);
  ports[0].complete();
  await reconnecting;
  expect(iface.isConnected).toBe(true);
  expect(ports[0].close).not.toHaveBeenCalled();
});

it('Synthetic Load stops its synchronous producer on dispose and can reconnect', async () => {
  const iface = new SyntheticLoadInterface();
  interfaces.push(iface);
  iface.configure({ plcs: 1, signalsPerPlc: 2, cycleMs: 10 });
  const connecting = iface.connect(settings);
  iface.dispose();
  await connecting;
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(50);
  expect(iface.stats().produced).toBe(0);
  await iface.connect(settings);
  await vi.advanceTimersByTimeAsync(20);
  expect(iface.isConnected).toBe(true);
  expect(iface.stats().produced).toBeGreaterThan(0);
  iface.dispose();
  expect(vi.getTimerCount()).toBe(0);
});
