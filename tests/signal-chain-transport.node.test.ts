// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { SignalTransport, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import type { LoopProbeAnnouncement, SignalChainStamp } from '../src/interfaces/signal-chain-types';

const probe: LoopProbeAnnouncement = { type: 'loop_probe', state: 'started', probeId: 'transport-probe', outSignal: 'Probe_Out', inSignal: 'Probe_In' };
function rig(leadingEdge = false) {
  const posts: TransportOutboundMessage[] = [];
  let failing = false;
  const socket: WebSocketLike = {
    readyState: 1, onopen: null, onclose: null, onerror: null, onmessage: null,
    close() { this.readyState = 3; }, send() { if (failing) throw new Error('socket lost'); },
  };
  const transport = new SignalTransport({ createSocket: () => socket, post: m => posts.push(m),
    timers: { now: () => 1000, setInterval: () => 1, setTimeout: () => 2, clearInterval() {}, clearTimeout() {} } });
  transport.handleInbound({ type: 'connect', settings: { url: 'ws://probe.test/ws', host: 'probe.test', port: 80, autoReconnect: false, leadingEdge } });
  socket.onopen?.({});
  const data = (signals: Record<string, boolean | number>) => socket.onmessage?.({ data: JSON.stringify({ type: 'data', signals }) });
  return { transport, socket, posts, data, fail: () => { failing = true; } };
}

describe('signal chain worker transport', () => {
  it('keeps the normal delta shape when no measurement is announced', () => {
    const r = rig(); r.data({ Probe_Out: true }); r.transport.flush();
    expect(r.posts.at(-1)).toEqual({ type: 'delta', signals: { Probe_Out: true } });
  });

  it('carries the last edge stamp and superseded count through a coalesced delta', () => {
    const r = rig(); r.transport.handleInbound({ type: 'loop_probe', probe });
    r.data({ Probe_Out: true }); r.data({ Probe_Out: false }); r.data({ Probe_Out: true });
    r.transport.flush();
    expect(r.posts.at(-1)).toMatchObject({ type: 'delta', signals: { Probe_Out: true }, chain: {
      received: 3, superseded: 2, stamp: { sequence: 3, value: true, probeId: probe.probeId },
    } });
  });

  it('includes the stamp on an immediate leading-edge delta', () => {
    const r = rig(true); r.transport.handleInbound({ type: 'loop_probe', probe }); r.data({ Probe_Out: true });
    expect(r.posts.at(-1)).toMatchObject({ type: 'delta', chain: { received: 1, superseded: 0 } });
  });

  it('records successful sends only, and never matches unrelated feedback', () => {
    const r = rig(); r.transport.handleInbound({ type: 'loop_probe', probe });
    const chain: SignalChainStamp = { probeId: probe.probeId, sequence: 1, value: true, recvAt: 100, commitAt: 110 };
    r.transport.handleInbound({ type: 'outgoing', signals: { Other: true }, chain });
    expect(r.posts.some(m => m.type === 'chain_sent')).toBe(false);
    r.transport.handleInbound({ type: 'outgoing', signals: { Probe_In: true, Other: true }, chain });
    expect(r.posts.at(-1)).toMatchObject({ type: 'chain_sent', stamp: { ...chain, sentAt: expect.any(Number) } });
    r.posts.length = 0; r.fail();
    r.transport.handleInbound({ type: 'outgoing', signals: { Probe_In: true }, chain });
    expect(r.posts.some(m => m.type === 'chain_sent')).toBe(false);
  });

  it.each(['model_gate', 'disconnect', 'close', 'ended'] as const)('clears measurement state on %s', action => {
    const r = rig(); r.transport.handleInbound({ type: 'loop_probe', probe });
    r.data({ Probe_Out: true });
    if (action === 'model_gate') r.transport.handleInbound({ type: action, allowed: true, leaseId: null });
    else if (action === 'disconnect') r.transport.handleInbound({ type: action });
    else if (action === 'close') r.socket.onclose?.({ code: 1006, reason: 'lost' });
    else r.transport.handleInbound({ type: 'loop_probe', probe: null });
    r.posts.length = 0;
    r.data({ Probe_Out: false }); r.transport.flush();
    expect(r.posts.filter(m => m.type === 'delta').every(m => !m.chain)).toBe(true);
  });
});
