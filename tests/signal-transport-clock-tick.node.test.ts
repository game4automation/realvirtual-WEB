// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalTransport, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import { ConnectClockTickChannel } from '../src/interfaces/connect-clock-tick';
import { attachClockTicks, createInlinePort } from '../src/interfaces/write-reconcile';
import type { TransportPort } from '../src/interfaces/websocket-realtime-interface';

class Socket implements WebSocketLike {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  readonly sent: unknown[] = [];
  constructor(_url: string) { Socket.instances.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const settings = { url: 'ws://localhost/ws', host: 'localhost', port: 80, autoReconnect: true };
beforeEach(() => { vi.useFakeTimers(); Socket.instances = []; });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('CONNECT clock wire and bounded tick forwarding', () => {
  it('keeps queued ticks and ACKs bound to their original socket port after reconnect', () => {
    function port() {
      let receive: (msg: TransportOutboundMessage) => void = () => {};
      const send = vi.fn();
      const value: TransportPort = { postMessage: send, terminate() {}, onMessage(cb) { receive = cb; } };
      return { value, send, deliver: (msg: TransportOutboundMessage) => receive(msg) };
    }
    const old = port(), next = port(), tick = vi.fn(), timeout = vi.fn();
    const oldChannel = attachClockTicks(old.value, () => {});
    oldChannel.enable(tick, timeout);
    oldChannel.disable();
    const channel = attachClockTicks(next.value, () => {});
    channel.enable(tick, timeout);
    const message = { type: 'tick' as const, seq: 1, postedAtMs: performance.timeOrigin + performance.now() };
    old.deliver(message); old.deliver({ type: 'clock_timeout' });
    expect(tick).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    expect(old.send).toHaveBeenLastCalledWith({ type: 'tick_ack' });
    expect(next.send).toHaveBeenCalledTimes(1); // only the new socket's enable
    next.deliver(message);
    expect(tick).toHaveBeenCalledOnce();
    expect(next.send).toHaveBeenLastCalledWith({ type: 'tick_ack' });
    channel.disable();
  });

  it('reports a missing tick from the transport worker and re-arms on recovery', () => {
    const posts: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post: msg => posts.push(structuredClone(msg)) });
    transport.handleInbound({ type: 'connect', settings }); Socket.instances[0].open();
    transport.handleInbound({ type: 'clock', intervalMs: 4 });
    Socket.instances[0].receive({ type: 'tick', seq: 1 });
    vi.advanceTimersByTime(11);
    expect(posts.filter(m => m.type === 'clock_timeout')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(posts.filter(m => m.type === 'clock_timeout')).toHaveLength(1);
    Socket.instances[0].receive({ type: 'tick', seq: 2 });
    vi.advanceTimersByTime(12);
    expect(posts.filter(m => m.type === 'clock_timeout')).toHaveLength(2);
    transport.handleInbound({ type: 'clock', intervalMs: 0 });
    vi.advanceTimersByTime(100);
    expect(posts.filter(m => m.type === 'clock_timeout')).toHaveLength(2);
    transport.handleInbound({ type: 'disconnect' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('acknowledges but ignores a tick queued before disabling and enabling the channel again', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const send = vi.fn(), tick = vi.fn();
    const channel = new ConnectClockTickChannel(send);
    channel.enable(tick);
    const queued = { type: 'tick' as const, seq: 1, postedAtMs: performance.timeOrigin + performance.now() - 1 };
    channel.disable(); channel.enable(tick);
    channel.receive(queued);
    expect(tick).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith({ type: 'tick_ack' });
    channel.disable();
  });

  it('sends exact enable/disable frames only on request, including reconnect', () => {
    const transport = new SignalTransport({ createSocket: url => new Socket(url), post() {} });
    transport.handleInbound({ type: 'connect', settings });
    const socket = Socket.instances[0]; socket.open();
    expect(socket.sent).not.toContainEqual({ type: 'clock', intervalMs: 4 });
    transport.handleInbound({ type: 'clock', intervalMs: 4 });
    transport.handleInbound({ type: 'clock', intervalMs: 4 });
    expect(socket.sent.filter(m => (m as { type: string }).type === 'clock')).toEqual([{ type: 'clock', intervalMs: 4 }]);
    socket.onclose?.({ code: 1006, reason: 'lost' });
    vi.advanceTimersByTime(500);
    const next = Socket.instances[1]; next.open();
    expect(next.sent).toContainEqual({ type: 'clock', intervalMs: 4 });
    transport.handleInbound({ type: 'clock', intervalMs: 0 });
    expect(next.sent.at(-1)).toEqual({ type: 'clock', intervalMs: 0 });
    transport.handleInbound({ type: 'disconnect' });
    transport.handleInbound({ type: 'connect', settings });
    Socket.instances[2].open();
    expect(Socket.instances[2].sent).not.toContainEqual({ type: 'clock', intervalMs: 4 });
    transport.handleInbound({ type: 'disconnect' });
  });

  it('keeps only the newest pending tick and preserves signal flush ordering and latency', () => {
    let now = 100;
    const posts: TransportOutboundMessage[] = [], references: TransportOutboundMessage[] = [];
    const transport = new SignalTransport({ createSocket: url => new Socket(url), clockNow: () => now,
      post(msg) { references.push(msg); posts.push(structuredClone(msg)); } });
    transport.handleInbound({ type: 'connect', settings });
    const socket = Socket.instances[0]; socket.open();
    socket.receive({ type: 'tick', seq: 0 });
    expect(posts.filter(m => m.type === 'tick')).toEqual([]);
    transport.handleInbound({ type: 'clock', intervalMs: 4 });
    socket.receive({ type: 'data', signals: { speed: 1 } });
    socket.receive({ type: 'tick', seq: 1 });
    for (let seq = 2; seq <= 20_000; seq++) { now++; socket.receive({ type: 'tick', seq }); }
    socket.receive({ type: 'data', signals: { speed: 2 } });
    vi.advanceTimersByTime(16);
    expect(posts.filter(m => m.type === 'tick')).toEqual([{ type: 'tick', seq: 1, postedAtMs: 100 }]);
    expect(posts.filter(m => m.type === 'delta')).toMatchObject([{ signals: { speed: 2 } }]);
    transport.handleInbound({ type: 'tick_ack' });
    expect(posts.filter(m => m.type === 'tick').at(-1)).toEqual({ type: 'tick', seq: 20_000, postedAtMs: now });
    const ticks = references.filter(m => m.type === 'tick');
    expect(ticks[0]).toBe(ticks[1]); // application message reused
    transport.handleInbound({ type: 'clock', intervalMs: 0 });
    transport.handleInbound({ type: 'tick_ack' });
    socket.receive({ type: 'tick', seq: 20_001 });
    expect(posts.filter(m => m.type === 'tick')).toHaveLength(2);
    transport.handleInbound({ type: 'disconnect' });
  });

  it('uses the same channel and exact wire through the production no-Worker port', () => {
    vi.stubGlobal('WebSocket', Socket);
    const port = createInlinePort();
    const channel = new ConnectClockTickChannel(msg => port.postMessage(msg));
    const tick = vi.fn();
    port.onMessage(msg => { if (msg.type === 'tick') channel.receive(msg); });
    port.postMessage({ type: 'connect', settings });
    const socket = Socket.instances[0]; socket.open();
    channel.enable(tick);
    socket.receive({ type: 'tick', seq: 1 }); socket.receive({ type: 'tick', seq: 5 });
    expect(tick.mock.calls.map(call => call[0])).toEqual([1, 5]);
    expect(tick.mock.calls[0][1]).toBeGreaterThan(0);
    channel.disable();
    socket.receive({ type: 'tick', seq: 6 });
    expect(tick).toHaveBeenCalledTimes(2);
    expect(socket.sent.slice(-2)).toEqual([{ type: 'clock', intervalMs: 4 }, { type: 'clock', intervalMs: 0 }]);
    port.terminate();
    expect(vi.getTimerCount()).toBe(0);
  });
});
