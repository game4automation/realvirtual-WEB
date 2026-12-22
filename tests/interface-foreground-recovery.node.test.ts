// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import { CtrlXInterface } from '../src/interfaces/ctrlx-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { SignalTransport, type TransportInboundMessage, type TransportOutboundMessage, type WebSocketLike, type WsMessage } from '../src/interfaces/signal-transport-core';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import { SignalStore, createSignalWriter } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { wireBoolSignal } from '../src/core/engine/rv-signal-wiring';
import type { RVViewer } from '../src/core/rv-viewer';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  values = { Held: true, Position: 10, Command: 0 };
  frames: WsMessage[] = [];
  close = vi.fn(() => { this.readyState = 3; });
  send(data: string): void {
    const frame = JSON.parse(data) as WsMessage;
    this.frames.push(frame);
    // Exercise the real transport import_request -> import_answer -> subscribe path.
    if (frame.type === 'import_request') this.message({
      type: 'import_answer', signals: this.values,
      signalTypes: { Held: 'PLCOutputBool', Position: 'PLCOutputInt', Command: 'PLCInputInt' },
    });
    if (frame.type === 'subscribe') this.message({ type: 'snapshot', signals: this.values });
  }
  open(): void { this.readyState = 1; this.onopen?.({}); }
  serverClose(): void { this.readyState = 3; this.onclose?.({ code: 1006, reason: 'network lost' }); }
  message(frame: WsMessage): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  framesOf(type: string): WsMessage[] { return this.frames.filter(frame => frame.type === type); }
}

class FakePort implements TransportPort {
  socket!: FakeSocket;
  private receive: (msg: TransportOutboundMessage) => void = () => {};
  private readonly transport = new SignalTransport({
    createSocket: () => this.socket = new FakeSocket(),
    // Queue posts just as a real worker does, including foreground health responses.
    post: msg => queueMicrotask(() => this.receive(msg)),
  });
  postMessage = vi.fn((msg: TransportInboundMessage): void => this.transport.handleInbound(msg));
  terminate = vi.fn(() => this.transport.handleInbound({ type: 'disconnect' }));
  onMessage(cb: (msg: TransportOutboundMessage) => void): void { this.receive = cb; }
}

class TestWs extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  constructor(private readonly ports: FakePort[]) { super(); }
  protected override createPort(): TransportPort {
    const port = new FakePort(); this.ports.push(port); return port;
  }
}
class TestCtrlX extends CtrlXInterface {
  protected override writeRuntime = writeRuntime;
  constructor(private readonly ports: FakePort[]) { super(); }
  protected override createPort(): TransportPort {
    const port = new FakePort(); this.ports.push(port); return port;
  }
}

const interfaces: WebSocketRealtimeInterface[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => {
  for (const iface of interfaces.splice(0)) iface.dispose();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

function harness(kind: 'ws' | 'ctrlx', autoConnect: boolean) {
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  const ports: FakePort[] = [];
  const iface = kind === 'ctrlx' ? new TestCtrlX(ports) : new TestWs(ports);
  interfaces.push(iface);
  const store = new SignalStore();
  store.register('Held', '/Model/Held', true, 'PLCOutputBool');
  store.register('Position', '/Model/Position', 10, 'PLCOutputInt');
  store.register('Command', '/Model/Command', 0, 'PLCInputInt');
  const writer = createSignalWriter(store, 'test:foreground', 'hmi');
  const reapply = new SignalReapplyRegistry();
  const held = vi.fn();
  wireBoolSignal(store, '/Model/Held', held, undefined, reapply);
  held.mockClear();
  const edge = vi.fn();
  store.subscribe('Held', edge);
  const synced = vi.fn();
  const viewer = {
    signalStore: store, setConnectionState: vi.fn(),
    emit: (event: string) => {
      if (event === 'interface-signals-synced') {
        synced(store.get('Held'), store.get('Position'), store.get('Command'));
        reapply.reapplyAll();
      }
    },
  } as unknown as RVViewer;
  iface.onModelLoaded({} as never, viewer);
  const settings = { ...INTERFACE_DEFAULTS, autoConnect, wsAddress: 'localhost' };
  const connections = vi.spyOn(iface, 'connect');
  const tick = () => { iface.onFixedUpdatePre(1 / 60); iface.onFixedUpdatePost(1 / 60); };
  const visibility = (hidden: boolean) => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); };
  async function establish() {
    const pending = iface.connect(settings);
    expect(ports).toHaveLength(1);
    ports[0].socket.open();
    await pending;
    await vi.advanceTimersByTimeAsync(20);
    tick();
    expect(iface.connectionState).toBe('connected');
    expect(ports[0].socket.framesOf('import_request')).toHaveLength(1);
    expect(synced).toHaveBeenCalledTimes(1);
    held.mockClear(); synced.mockClear(); edge.mockClear();
  }
  async function loseInBackground() {
    visibility(true);
    ports[0].socket.serverClose();
    await Promise.resolve();
    expect(iface.connectionState).toBe('disconnected');
  }
  return { iface, store, writer, ports, held, edge, synced, connections, visibility, tick, establish, loseInBackground };
}

describe.each(['ws', 'ctrlx'] as const)('%s foreground recovery', kind => {
  describe.each([false, true])('autoConnect=%s', autoConnect => {
    it.each(['delivered', 'queued'] as const)('recovers with a %s native close through discovery and fixed ticks, preserving levels and replaying once after the snapshot', async closeDelivery => {
      const h = harness(kind, autoConnect);
      await h.establish();
      h.writer.set('Command', 7);
      h.tick();
      if (closeDelivery === 'queued') {
        h.visibility(true);
        h.ports[0].socket.serverClose(); // Worker posted closed; the facade has not received it yet.
        expect(h.iface.isConnected).toBe(true);
        h.visibility(false); // The health check deduplicates closed but still acknowledges it.
        expect(h.connections).toHaveBeenCalledTimes(1);
        await Promise.resolve();
      } else {
        await h.loseInBackground();
        h.visibility(false);
      }
      expect(h.connections).toHaveBeenCalledTimes(2);
      expect(h.iface.connectionState).toBe('connecting');
      expect(h.ports).toHaveLength(2);
      const port = h.ports[1];
      port.socket.values.Position = 42;
      port.socket.open();
      await h.connections.mock.results[1].value;
      expect(h.iface.connectionState).toBe('connected');
      expect(port.socket.framesOf('import_request')).toHaveLength(1);
      expect(h.iface.discoveredSignals.map(signal => signal.name)).toEqual(['Held', 'Position', 'Command']);
      expect(h.synced).not.toHaveBeenCalled();
      expect(h.held).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      expect(h.store.get('Position')).toBe(10); // Transport delivery alone cannot commit store values.
      h.tick();
      expect(h.store.get('Held')).toBe(true);
      expect(h.store.get('Command')).toBe(7); // The reconnect snapshot must not erase held local feedback.
      expect(h.store.get('Position')).toBe(42);
      expect(h.store.getWriterInventory()).toContainEqual(expect.objectContaining({
        signal: 'Position', writerId: `interface:${h.iface.id}`, writerKind: 'interface',
      }));
      expect(h.store.getWriterInventory().some(entry => entry.writerId === 'unknown')).toBe(false);
      expect(h.synced).toHaveBeenCalledExactlyOnceWith(true, 42, 7);
      expect(h.held.mock.calls).toEqual([[true, { replay: true }]]);
      expect(h.edge).not.toHaveBeenCalled();

      h.writer.set('Command', 9);
      port.postMessage.mockClear();
      expect(port.socket.framesOf('data').some(frame => frame.signals?.Command === 9)).toBe(false);
      h.tick();
      expect(port.postMessage).toHaveBeenCalledWith({ type: 'outgoing', signals: { Command: 9 } });
      expect(port.socket.framesOf('data').some(frame => frame.signals?.Command === 9)).toBe(true);
      port.socket.message({ type: 'data', signals: { Position: 43, Held: true } });
      await vi.advanceTimersByTimeAsync(20);
      h.tick();
      expect(h.store.get('Position')).toBe(43);
      await vi.advanceTimersByTimeAsync(2100);
      h.tick();
      expect(h.synced).toHaveBeenCalledTimes(1);
      expect(h.held).toHaveBeenCalledTimes(1);
      expect(h.edge).not.toHaveBeenCalled();
      expect(h.connections).toHaveBeenCalledTimes(2);
      expect(h.ports).toHaveLength(2); // The base reconnect timer cannot replace recovery's socket.
    });

    it('keeps repeated visibility during a pending handshake single-flight, even past the retry delay', async () => {
      const h = harness(kind, autoConnect);
      await h.establish();
      await h.loseInBackground();
      h.visibility(false);
      h.visibility(false);
      h.visibility(true); h.visibility(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.connections).toHaveBeenCalledTimes(2);
      expect(h.ports).toHaveLength(2);
      expect(h.ports[1].socket.readyState).toBe(0);
      expect(h.ports[1].socket.close).not.toHaveBeenCalled();
      h.ports[1].socket.open();
      await h.connections.mock.results[1].value;
      expect(h.iface.isConnected).toBe(true);
    });

    it.each([
      ['disconnect', false], ['dispose', false], ['disconnect', true], ['dispose', true],
    ] as const)('removes eligibility on deliberate %s in the background (network already lost=%s)', async (action, lost) => {
      const h = harness(kind, autoConnect);
      await h.establish();
      if (lost) await h.loseInBackground();
      else h.visibility(true);
      h.iface[action]();
      h.visibility(false);
      await vi.advanceTimersByTimeAsync(2100);
      expect(h.iface.connectionState).toBe('disconnected');
      expect(h.ports).toHaveLength(1);
      expect(h.connections).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not connect a session that has never opened', () => {
      const h = harness(kind, autoConnect);
      h.visibility(true); h.visibility(false);
      expect(h.connections).not.toHaveBeenCalled();
      expect(h.ports).toHaveLength(0);
    });

    it('does not grant foreground recovery to an initial handshake that never opened', async () => {
      const h = harness(kind, autoConnect);
      const pending = h.iface.connect({ ...INTERFACE_DEFAULTS, autoConnect, wsAddress: 'localhost' });
      h.ports[0].socket.serverClose();
      await expect(pending).rejects.toThrow('network lost');
      h.visibility(true); h.visibility(false);
      expect(h.connections).toHaveBeenCalledTimes(1);
      expect(h.ports).toHaveLength(1);
      h.iface.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('returns to a healthy session without discovery, reconnect or replay', async () => {
      const h = harness(kind, autoConnect);
      await h.establish();
      h.visibility(true); h.visibility(false); h.visibility(false);
      await vi.advanceTimersByTimeAsync(2100);
      h.tick();
      expect(h.iface.isConnected).toBe(true);
      expect(h.ports).toHaveLength(1);
      expect(h.connections).toHaveBeenCalledTimes(1);
      expect(h.ports[0].socket.framesOf('import_request')).toHaveLength(1);
      expect(h.synced).not.toHaveBeenCalled();
      expect(h.held).not.toHaveBeenCalled();
      expect(h.edge).not.toHaveBeenCalled();
    });

    it('recovers a missed native close reported asynchronously by the visibility health check', async () => {
      const h = harness(kind, autoConnect);
      await h.establish();
      h.visibility(true);
      h.ports[0].socket.readyState = 3;
      h.visibility(false);
      await Promise.resolve();
      expect(h.connections).toHaveBeenCalledTimes(2);
      expect(h.ports).toHaveLength(2);
      h.ports[1].socket.open();
      await h.connections.mock.results[1].value;
      expect(h.iface.isConnected).toBe(true);
    });

    it('ends the foreground recovery window after a healthy visibility acknowledgement', async () => {
      const h = harness(kind, autoConnect);
      await h.establish();
      h.visibility(true); h.visibility(false); h.visibility(false);
      await Promise.resolve();
      h.ports[0].socket.serverClose();
      await Promise.resolve();
      expect(h.iface.connectionState).toBe('disconnected');
      expect(h.connections).toHaveBeenCalledTimes(1);
      expect(h.ports).toHaveLength(1);
    });

    it('catches a failed foreground handshake and leaves timed retries dependent on autoConnect', async () => {
      const h = harness(kind, autoConnect);
      await h.establish();
      await h.loseInBackground();
      h.visibility(false);
      h.ports[1].socket.serverClose();
      await expect(h.connections.mock.results[1].value).rejects.toThrow('network lost');
      expect(h.iface.connectionState).toBe('error');
      await vi.advanceTimersByTimeAsync(500);
      expect(h.ports).toHaveLength(autoConnect ? 3 : 2);
      if (!autoConnect) h.visibility(false); // A failed recovery retains eligibility for the next visible event.
      h.ports[2].socket.open();
      await h.connections.mock.results[2].value;
      expect(h.iface.isConnected).toBe(true);
    });
  });
});

describe('SignalTransport foreground ownership', () => {
  it.each([false, true])('leaves CONNECTING untouched with autoReconnect=%s', autoReconnect => {
    const socket = new FakeSocket();
    const createSocket = vi.fn(() => socket);
    const post = vi.fn();
    const transport = new SignalTransport({ createSocket, post });
    transport.handleInbound({ type: 'connect', settings: { url: 'ws://localhost', host: 'localhost', port: 80, autoReconnect } });
    transport.handleInbound({ type: 'visible' });
    transport.handleInbound({ type: 'visible' });
    expect(createSocket).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(post.mock.calls).toEqual([[{ type: 'visible_checked' }], [{ type: 'visible_checked' }]]);
    transport.handleInbound({ type: 'disconnect' });
  });

  it.each([2, 3])('reports an unreported dead socket (state %s) once without opening a replacement', state => {
    const socket = new FakeSocket();
    const createSocket = vi.fn(() => socket);
    const post = vi.fn();
    const transport = new SignalTransport({ createSocket, post });
    transport.handleInbound({ type: 'connect', settings: { url: 'ws://localhost', host: 'localhost', port: 80, autoReconnect: false, foregroundRecovery: 'facade' } });
    socket.open();
    post.mockClear();
    socket.readyState = state;
    const nativeClose = socket.onclose;
    transport.handleInbound({ type: 'visible' });
    transport.handleInbound({ type: 'visible' });
    nativeClose?.({ code: 1006, reason: 'late native close' });
    expect(createSocket).toHaveBeenCalledTimes(1);
    expect(post.mock.calls).toEqual([
      [{ type: 'closed', reason: 'WebSocket closed while hidden' }],
      [{ type: 'visible_checked' }], [{ type: 'visible_checked' }],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    transport.handleInbound({ type: 'disconnect' });
  });

  it('does not re-report a close already delivered to the facade', () => {
    const socket = new FakeSocket();
    const createSocket = vi.fn(() => socket);
    const post = vi.fn();
    const transport = new SignalTransport({ createSocket, post });
    transport.handleInbound({ type: 'connect', settings: { url: 'ws://localhost', host: 'localhost', port: 80, autoReconnect: false, foregroundRecovery: 'facade' } });
    socket.open(); socket.serverClose();
    post.mockClear();
    transport.handleInbound({ type: 'visible' });
    expect(createSocket).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'visible_checked' });
    transport.handleInbound({ type: 'disconnect' });
  });
});
