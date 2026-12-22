// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalTransport, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import { createInlinePort } from '../src/interfaces/write-reconcile';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import type { TransportInboundMessage } from '../src/interfaces/signal-transport-core';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import * as writeRuntime from '../src/interfaces/write-reconcile';

class Socket implements WebSocketLike {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  constructor(_url: string) { Socket.instances.push(this); }
  send(_data: string): void {}
  close(): void { this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({}); }
  receive(signals: Record<string, number>, type = 'data'): void {
    this.onmessage?.({ data: JSON.stringify({ type, signals }) });
  }
  loseConnection(): void { this.readyState = 3; this.onclose?.({ code: 1006, reason: 'test' }); }
}

const settings = { url: 'ws://localhost/ws', host: 'localhost', port: 80, autoReconnect: true };
beforeEach(() => { vi.useFakeTimers(); Socket.instances = []; });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('signal transport interval switch', () => {
  it('switches 16 -> 4 -> 16 ms with buffered values intact and one live flush timer', () => {
    const posts: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post: msg => posts.push(msg) });
    transport.handleInbound({ type: 'connect', settings });
    const socket = Socket.instances[0]; socket.open();
    const deltas = () => posts.filter(p => p.type === 'delta');
    socket.receive({ position: 1 });
    vi.advanceTimersByTime(8);
    transport.handleInbound({ type: 'settings', flushIntervalMs: 4 });
    vi.advanceTimersByTime(3);
    expect(deltas()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(deltas()).toMatchObject([{ signals: { position: 1 } }]);
    socket.receive({ position: 2 });
    vi.advanceTimersByTime(1);
    transport.handleInbound({ type: 'settings', flushIntervalMs: 16 });
    socket.receive({ position: 3, speed: 10 });
    vi.advanceTimersByTime(15);
    expect(deltas()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(deltas()[1]).toMatchObject({ signals: { position: 3, speed: 10 } });
    expect(vi.getTimerCount()).toBe(2); // one flush, one heartbeat
    expect(Socket.instances).toHaveLength(1);
    transport.handleInbound({ type: 'disconnect' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the leading edge and its minimum post gap when only the interval changes', () => {
    const posts: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post: msg => posts.push(msg) });
    transport.handleInbound({ type: 'connect', settings: { ...settings, leadingEdge: true } });
    const socket = Socket.instances[0]; socket.open();
    socket.receive({ value: 1 }); // leading edge immediately
    socket.receive({ value: 2 }); // buffered
    transport.handleInbound({ type: 'settings', flushIntervalMs: 4 });
    vi.advanceTimersByTime(3);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(2);
    vi.advanceTimersByTime(4);
    socket.receive({ value: 3 }); // still a leading edge, no timer advance needed
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(3);
    transport.handleInbound({ type: 'disconnect' });
  });

  it('retains the selected raster on automatic reconnect and resets it on a new classic connection', () => {
    const posts: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post: msg => posts.push(msg) });
    transport.handleInbound({ type: 'connect', settings });
    Socket.instances[0].open();
    transport.handleInbound({ type: 'settings', flushIntervalMs: 4 });
    Socket.instances[0].loseConnection();
    vi.advanceTimersByTime(500);
    const reconnected = Socket.instances[1]; reconnected.open();
    reconnected.receive({ value: 1 });
    vi.advanceTimersByTime(4);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(1);
    transport.handleInbound({ type: 'disconnect' });
    transport.handleInbound({ type: 'connect', settings });
    Socket.instances[2].open(); Socket.instances[2].receive({ value: 2 });
    vi.advanceTimersByTime(15);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(2);
    transport.handleInbound({ type: 'disconnect' });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('ignores an invalid interval %s without losing the buffer', ms => {
    const posts: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post: msg => posts.push(msg) });
    transport.handleInbound({ type: 'connect', settings }); Socket.instances[0].open();
    Socket.instances[0].receive({ value: 1 });
    transport.handleInbound({ type: 'settings', flushIntervalMs: ms });
    vi.advanceTimersByTime(16);
    expect(posts.filter(p => p.type === 'delta')).toMatchObject([{ signals: { value: 1 } }]);
    expect(vi.getTimerCount()).toBe(2);
    transport.handleInbound({ type: 'disconnect' });
  });

  it('uses the same live interval switching through the production no-Worker port', () => {
    vi.stubGlobal('WebSocket', Socket);
    const port = createInlinePort();
    const posts: TransportOutboundMessage[] = [];
    port.onMessage(msg => posts.push(msg));
    port.postMessage({ type: 'connect', settings }); Socket.instances[0].open();
    Socket.instances[0].receive({ value: 1 });
    port.postMessage({ type: 'settings', flushIntervalMs: 4 });
    vi.advanceTimersByTime(4);
    expect(posts.filter(p => p.type === 'delta')).toMatchObject([{ signals: { value: 1 } }]);
    Socket.instances[0].receive({ value: 2 });
    port.postMessage({ type: 'settings', flushIntervalMs: 16 });
    vi.advanceTimersByTime(15);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(posts.filter(p => p.type === 'delta')).toHaveLength(2);
    port.terminate();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the facade sends the owner-selected raster initially, live and after reconnect', async () => {
    const inbound: TransportInboundMessage[] = [];
    let receive: ((msg: TransportOutboundMessage) => void) | null = null;
    class Interface extends WebSocketRealtimeInterface {
      protected override writeRuntime = writeRuntime;
      protected override createPort() {
        return {
          postMessage(msg: TransportInboundMessage) { inbound.push(msg); },
          onMessage(cb: (msg: TransportOutboundMessage) => void) { receive = cb; },
          terminate() {},
        };
      }
      async open() {
        const opening = this.doConnect(INTERFACE_DEFAULTS);
        receive!({ type: 'open' });
        await opening;
      }
      closePort() { this.doDisconnect(); }
    }
    const iface = new Interface();
    iface.setFlushIntervalMs(4);
    await iface.open();
    iface.setFlushIntervalMs(16);
    expect(inbound.filter(m => m.type === 'settings')).toContainEqual({ type: 'settings', flushIntervalMs: 16 });
    iface.closePort();
    await iface.open();
    const connects = inbound.filter(m => m.type === 'connect');
    expect(connects.map(m => m.settings.flushIntervalMs)).toEqual([4, 16]);
    iface.closePort();
  });
});
