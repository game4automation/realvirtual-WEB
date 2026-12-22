// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-transport-core tests (Plan 235, Phase B4).
 *
 * Validates the Web Worker transport engine WITHOUT a real Worker:
 *   - Coalescing: many fast `data` messages collapse into ONE delta (last wins).
 *   - Handshake: init on open, import_request → import_answer → subscribe.
 *   - Outgoing (viewer → PLC): `outgoing` inbound → single `data` frame on the socket.
 *   - Heartbeat keeps the socket fed on its own interval (background-tab robustness).
 *   - Reconnect is disabled when autoReconnect is false; resync-on-visible reconnects.
 *
 * A manual timer set (setInterval/setTimeout registry) is used instead of
 * vitest fake timers, which interact poorly with the Playwright browser provider.
 */

import { describe, it, expect } from 'vitest';
import { SIGNAL_TEXT_HARD_LIMIT } from '../src/core/engine/rv-signal-text';
import {
  Coalescer,
  parseSignalValues,
  reconnectDelay,
  SignalTransport,
  type TransportOutboundMessage,
  type TransportTimers,
  type WebSocketLike,
} from '../src/interfaces/signal-transport-core';

// ── Manual timer harness ───────────────────────────────────────────────────

interface TimerEntry {
  id: number;
  cb: () => void;
  ms: number;
  repeat: boolean;
}

class FakeTimers implements TransportTimers {
  private next = 1;
  private timers = new Map<number, TimerEntry>();
  private clock = 0;

  setInterval = (cb: () => void, ms: number): number => {
    const id = this.next++;
    this.timers.set(id, { id, cb, ms, repeat: true });
    return id;
  };
  clearInterval = (h: number): void => { this.timers.delete(h); };
  setTimeout = (cb: () => void, ms: number): number => {
    const id = this.next++;
    this.timers.set(id, { id, cb, ms, repeat: false });
    return id;
  };
  clearTimeout = (h: number): void => { this.timers.delete(h); };
  now = (): number => this.clock;
  /** Advance the transport clock (ms). */
  advance(ms: number): void { this.clock += ms; }

  /** Fire all currently-registered interval callbacks once (a "frame tick"). */
  tickIntervals(): void {
    for (const t of [...this.timers.values()]) {
      if (t.repeat) t.cb();
    }
  }

  /** Fire and remove the first pending timeout (e.g. reconnect). */
  fireNextTimeout(): boolean {
    for (const t of [...this.timers.values()]) {
      if (!t.repeat) {
        this.timers.delete(t.id);
        t.cb();
        return true;
      }
    }
    return false;
  }

  hasInterval(): boolean {
    return [...this.timers.values()].some((t) => t.repeat);
  }
  hasTimeout(): boolean {
    return [...this.timers.values()].some((t) => !t.repeat);
  }
}

// ── Mock WebSocket ──────────────────────────────────────────────────────────

class MockSocket implements WebSocketLike {
  static readonly OPEN = 1;
  readyState = 0; // CONNECTING
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  sent: string[] = [];
  closed = false;

  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; this.readyState = 3; }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  serverClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  /** Parsed frames sent by the transport. */
  frames(): Array<{ type: string; [k: string]: unknown }> {
    return this.sent.map((s) => JSON.parse(s));
  }
  framesOfType(type: string): Array<{ type: string; [k: string]: unknown }> {
    return this.frames().filter((f) => f.type === type);
  }
}

// ── Harness ─────────────────────────────────────────────────────────────────

interface Harness {
  transport: SignalTransport;
  timers: FakeTimers;
  posts: TransportOutboundMessage[];
  sockets: MockSocket[];
  socket: () => MockSocket;
}

function makeHarness(opts?: { autoReconnect?: boolean; leadingEdge?: boolean; foregroundRecovery?: 'facade' | 'transport' }): Harness {
  const timers = new FakeTimers();
  const posts: TransportOutboundMessage[] = [];
  const sockets: MockSocket[] = [];

  const transport = new SignalTransport({
    createSocket: (_url: string): WebSocketLike => {
      const s = new MockSocket();
      sockets.push(s);
      return s;
    },
    post: (msg) => posts.push(msg),
    timers,
    flushIntervalMs: 16,
    heartbeatIntervalMs: 1000,
  });

  transport.handleInbound({
    type: 'connect',
    settings: {
      url: 'ws://localhost:7000/',
      host: 'localhost',
      port: 7000,
      foregroundRecovery: opts?.foregroundRecovery,
      autoReconnect: opts?.autoReconnect ?? false,
      ...(opts?.leadingEdge !== undefined ? { leadingEdge: opts.leadingEdge } : {}),
    },
  });

  return {
    transport,
    timers,
    posts,
    sockets,
    socket: () => sockets[sockets.length - 1],
  };
}

// ── Coalescer ───────────────────────────────────────────────────────────────

describe('write reconciliation transport', () => {
  it('advertises capability and carries the ordered handshake on the same socket', () => {
    const h = makeHarness(); h.socket().open();
    expect(h.socket().framesOfType('init')[0].capabilities).toEqual({ writeReconcile: true });
    h.transport.handleInbound({ type: 'resync_request', request: { type: 'resync_begin', requestId: 'r', manual: true } });
    expect(h.socket().framesOfType('resync_begin')[0].manual).toBe(true);
    h.socket().message({ type: 'resync_ready', requestId: 'r', ok: true, signals: ['A'] });
    expect(h.posts).toContainEqual({ type: 'resync_ready', requestId: 'r', ok: true, reason: undefined, signals: ['A'] });
    h.transport.handleInbound({ type: 'resync_request', request: { type: 'data', resyncId: 'r', signals: { A: true } } });
    h.transport.handleInbound({ type: 'resync_request', request: { type: 'resync_end', requestId: 'r' } });
    expect(h.socket().frames().slice(-3).map(f => f.type)).toEqual(['resync_begin', 'data', 'resync_end']);
    h.socket().message({ type: 'resync_result', requestId: 'r', ok: true, interfaces: ['plc'], message: 'Supported interfaces only.' });
    expect(h.posts).toContainEqual({ type: 'resync_result', requestId: 'r', ok: true, reason: undefined, interfaces: ['plc'], message: 'Supported interfaces only.' });
    h.transport.handleInbound({ type: 'disconnect' });
  });
  it('counts gate and socket drops and forwards lease refusals', () => {
    const h = makeHarness(); h.socket().open();
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: null });
    h.transport.handleInbound({ type: 'outgoing', signals: { A: true, B: false } });
    h.timers.fireNextTimeout();
    expect(h.posts).toContainEqual({ type: 'send_dropped', count: 2, cause: 'gate' });
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: null });
    h.socket().serverClose();
    h.transport.handleInbound({ type: 'outgoing', signals: { A: true } });
    h.timers.fireNextTimeout();
    expect(h.posts).toContainEqual({ type: 'send_dropped', count: 1, cause: 'socket' });
    h.socket().message({ type: 'write_refused', reason: 'lease', count: 4 });
    expect(h.posts).toContainEqual({ type: 'write_refused', reason: 'lease', count: 4 });
    h.transport.handleInbound({ type: 'disconnect' });
  });
});

describe('Coalescer', () => {
  it('coalesces multiple values per name — last value wins', () => {
    const c = new Coalescer();
    c.merge({ A: 1, B: true });
    c.merge({ A: 2 });
    c.merge({ A: 3, C: 5 });

    expect(c.size).toBe(3);
    const drained = c.drain();
    expect(drained).toEqual({ A: 3, B: true, C: 5 });
  });

  it('drain clears the buffer and returns null when empty', () => {
    const c = new Coalescer();
    expect(c.drain()).toBeNull();
    c.merge({ A: 1 });
    expect(c.drain()).toEqual({ A: 1 });
    expect(c.drain()).toBeNull();
    expect(c.size).toBe(0);
  });
});

describe('parseSignalValues', () => {
  it('preserves declared text, including numeric and boolean-looking strings', () => {
    expect(parseSignalValues({ Code: '0042', Label: 'True', Empty: '', Speed: '12' }, new Set(['Code', 'Label', 'Empty'])))
      .toEqual({ Code: '0042', Label: 'True', Empty: '', Speed: 12 });
  });
  it('clamps text at the hard limit without splitting surrogate pairs', () => {
    const prefix = 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT - 1);
    expect(parseSignalValues({ Code: prefix + '\u{1f680}tail' }, new Set(['Code'])))
      .toEqual({ Code: prefix });
  });
  it('keeps numeric-only CONNECT and Unity fixtures unchanged', () => {
    const frame = { Run: true, Count: 42, Speed: 3.5, LegacyCount: '12', LegacyBool: 'False', Unknown: { value: 1 } };
    expect(parseSignalValues(frame, new Set()))
      .toEqual({ Run: true, Count: 42, Speed: 3.5, LegacyCount: 12, LegacyBool: false });
  });
  it('models an old viewer ignoring text in a mixed recorded frame without error', () => {
    const frame = { Run: true, Speed: '12', Code: 'PART-0042', Unknown: null };
    expect(parseSignalValues(frame, new Set())).toEqual({ Run: true, Speed: 12 });
    expect(parseSignalValues(frame, new Set(['Code']))).toEqual({ Run: true, Speed: 12, Code: 'PART-0042' });
  });
  it('passes through booleans and numbers, coerces strings', () => {
    expect(parseSignalValues({ a: true, b: 3.5, c: 'true', d: 'False', e: '42', f: 'nope' }))
      .toEqual({ a: true, b: 3.5, c: true, d: false, e: 42 });
  });
  it('returns empty object for undefined', () => {
    expect(parseSignalValues(undefined)).toEqual({});
  });
});

describe('text transport configuration', () => {
  it('keeps numeric-only import and data fixture values byte-identical', () => {
    const h = makeHarness();
    h.socket().open();
    const imported = JSON.parse('{"type":"import_answer","signals":{"Run":false,"Speed":12.5,"Count":42},"signalTypes":{"Run":"PLCOutputBool","Speed":"PLCInputFloat","Count":"PLCOutputInt"}}');
    h.socket().message(imported);
    expect(JSON.stringify(h.posts.find(m => m.type === 'import_answer'))).toBe(JSON.stringify(imported));
    const data = JSON.parse('{"type":"data","version":2,"signals":{"Run":true,"Speed":12.5,"Count":43}}');
    h.socket().message(data);
    h.timers.tickIntervals();
    const delta = h.posts.find(m => m.type === 'delta');
    expect(delta?.type === 'delta' && JSON.stringify(delta.signals)).toBe(JSON.stringify(data.signals));
    h.transport.handleInbound({ type: 'disconnect' });
  });
  it('uses import types before the host reply, replaces them on rediscovery and reconnect', () => {
    const h = makeHarness({ autoReconnect: true });
    h.socket().open();
    const frame = { Code: '0042', Speed: '12' };
    for (const type of ['PLCOutputText', 'PLCOutputFloat', 'PLCOutputText']) {
      h.socket().message({ type: 'import_answer', signals: frame, signalTypes: { Code: type, Speed: 'PLCOutputFloat' } });
      h.socket().message({ type: 'snapshot', signals: frame });
      h.timers.tickIntervals();
      expect(h.posts.filter(m => m.type === 'delta').at(-1))
        .toEqual({ type: 'delta', signals: { Code: type === 'PLCOutputText' ? '0042' : 42, Speed: 12 } });
    }
    h.socket().serverClose();
    expect(h.timers.fireNextTimeout()).toBe(true);
    h.socket().open();
    h.socket().message({ type: 'import_answer', signals: frame, signalTypes: { Code: 'PLCOutputText' } });
    h.socket().message({ type: 'snapshot', signals: frame });
    h.timers.tickIntervals();
    expect(h.posts.filter(m => m.type === 'delta').at(-1))
      .toEqual({ type: 'delta', signals: { Code: '0042', Speed: 12 } });
    h.transport.handleInbound({ type: 'disconnect' });
  });
  it('accepts text settings without resetting the leading-edge option', () => {
    const h = makeHarness({ leadingEdge: true });
    h.socket().open();
    for (const textNames of [['Code'], [], ['Code']]) {
      h.transport.handleInbound({ type: 'settings', textNames });
      h.timers.advance(16);
      h.socket().message({ type: 'data', signals: { Code: '0042' } });
      expect(h.posts.filter(m => m.type === 'delta').at(-1))
        .toEqual({ type: 'delta', signals: { Code: textNames.length ? '0042' : 42 } });
    }
    h.transport.handleInbound({ type: 'disconnect' });
  });
});

describe('reconnectDelay', () => {
  it('grows exponentially and caps', () => {
    expect(reconnectDelay(0)).toBe(500);
    expect(reconnectDelay(1)).toBe(1000);
    expect(reconnectDelay(2)).toBe(2000);
    expect(reconnectDelay(20)).toBe(30_000); // capped
  });
});

// ── SignalTransport ─────────────────────────────────────────────────────────

describe('SignalTransport — handshake', () => {
  it('sends init on open and posts open', () => {
    const h = makeHarness();
    h.socket().open();

    expect(h.socket().framesOfType('init')).toHaveLength(1);
    expect(h.posts.find((p) => p.type === 'open')).toBeTruthy();
  });

  it('discovery: import_request → import_answer post → subscribe', () => {
    const h = makeHarness();
    h.socket().open();

    h.transport.handleInbound({ type: 'discover' });
    expect(h.socket().framesOfType('import_request')).toHaveLength(1);

    h.socket().message({
      type: 'import_answer',
      signals: { Start: false, Speed: 100 },
      signalTypes: { Start: 'PLCInputBool', Speed: 'PLCOutputFloat' },
    });

    const answer = h.posts.find((p) => p.type === 'import_answer');
    expect(answer).toMatchObject({
      type: 'import_answer',
      signals: { Start: false, Speed: 100 },
    });

    const sub = h.socket().framesOfType('subscribe')[0];
    expect(sub.subscribe).toEqual(['Start', 'Speed']);
  });

  it('discover before open is deferred until open', () => {
    const h = makeHarness();
    h.transport.handleInbound({ type: 'discover' });
    // Not open yet — no import_request sent.
    expect(h.socket().framesOfType('import_request')).toHaveLength(0);

    h.socket().open();
    expect(h.socket().framesOfType('import_request')).toHaveLength(1);
  });
});

describe('SignalTransport — coalescing to a single delta', () => {
  it.each(['data', 'snapshot'])('accepts untagged and own-lease %s values only while the model gate is open', type => {
    const h = makeHarness();
    h.socket().open();
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'L1' });
    const deltas = () => h.posts.filter(p => p.type === 'delta');

    for (const leaseId of [undefined, null]) {
      h.socket().message({ type, leaseId, signals: { A: 1 } });
      h.timers.tickIntervals();
    }
    expect(deltas()).toEqual([
      { type: 'delta', leaseId: 'L1', signals: { A: 1 } },
      { type: 'delta', leaseId: 'L1', signals: { A: 1 } },
    ]);

    h.socket().message({ type, leaseId: 'other', signals: { A: 2 } });
    h.timers.tickIntervals();
    expect(deltas()).toHaveLength(2);

    h.socket().message({ type, leaseId: 'L1', signals: { A: 3 } });
    h.timers.tickIntervals();
    expect(deltas()).toHaveLength(3);
    expect(deltas()[2]).toEqual({ type: 'delta', leaseId: 'L1', signals: { A: 3 } });

    h.socket().message({ type, signals: { A: 4 } });
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: 'L1' });
    for (const leaseId of [undefined, null, 'other', 'L1']) {
      h.socket().message({ type, leaseId, signals: { A: 5 } });
    }
    h.timers.tickIntervals();
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'L1' });
    h.timers.tickIntervals();
    expect(deltas()).toHaveLength(3);
  });

  it('collapses many fast data messages into ONE delta (last value wins)', () => {
    const h = makeHarness();
    h.socket().open();

    // Several fast incoming messages BEFORE a flush tick.
    h.socket().message({ type: 'data', signals: { A: 1 } });
    h.socket().message({ type: 'data', signals: { A: 2, B: true } });
    h.socket().message({ type: 'data', signals: { A: 3 } });

    // No delta posted yet — coalesced in the map.
    expect(h.posts.filter((p) => p.type === 'delta')).toHaveLength(0);

    // One flush tick → exactly one delta with the last values.
    h.timers.tickIntervals();

    const deltas = h.posts.filter((p): p is Extract<TransportOutboundMessage, { type: 'delta' }> => p.type === 'delta');
    expect(deltas).toHaveLength(1);
    expect(deltas[0].signals).toEqual({ A: 3, B: true });
  });

  it('does not post a delta when nothing changed', () => {
    const h = makeHarness();
    h.socket().open();
    h.timers.tickIntervals();
    expect(h.posts.filter((p) => p.type === 'delta')).toHaveLength(0);
  });

  it('snapshot messages are coalesced like data', () => {
    const h = makeHarness();
    h.socket().open();
    h.socket().message({ type: 'snapshot', signals: { X: 7 } });
    h.socket().message({ type: 'data', signals: { X: 9 } });
    h.timers.tickIntervals();

    const deltas = h.posts.filter((p): p is Extract<TransportOutboundMessage, { type: 'delta' }> => p.type === 'delta');
    expect(deltas).toHaveLength(1);
    expect(deltas[0].signals).toEqual({ X: 9 });
  });
});

describe('SignalTransport — outgoing (viewer → PLC)', () => {
  it('posts outgoing signals as a single data frame on the socket', () => {
    const h = makeHarness();
    h.socket().open();

    h.transport.handleInbound({ type: 'outgoing', signals: { Start: true, Speed: 250 } });

    const dataFrames = h.socket().framesOfType('data');
    expect(dataFrames).toHaveLength(1);
    expect(dataFrames[0].signals).toEqual({ Start: true, Speed: 250 });
    expect(dataFrames[0].version).toBe(2);
  });

  it('drops outgoing when the socket is not open', () => {
    const h = makeHarness();
    // never opened
    h.transport.handleInbound({ type: 'outgoing', signals: { Start: true } });
    expect(h.socket().framesOfType('data')).toHaveLength(0);
  });
});

describe('SignalTransport — heartbeat', () => {
  it('sends periodic init frames after open (background-tab keep-alive)', () => {
    const h = makeHarness();
    h.socket().open();

    const before = h.socket().framesOfType('init').length; // 1 (handshake)
    h.timers.tickIntervals(); // fires flush + heartbeat intervals
    const after = h.socket().framesOfType('init').length;

    expect(after).toBeGreaterThan(before);
  });
});

describe('SignalTransport — close / reconnect', () => {
  it('posts closed on server close and does NOT reconnect when autoReconnect=false', () => {
    const h = makeHarness({ autoReconnect: false });
    h.socket().open();
    h.socket().serverClose(1006, 'gone');

    expect(h.posts.find((p) => p.type === 'closed')).toMatchObject({ type: 'closed', reason: 'gone' });
    // no reconnect timeout scheduled
    expect(h.timers.hasTimeout()).toBe(false);
    // stops the flush/heartbeat intervals on close
    expect(h.timers.hasInterval()).toBe(false);
  });

  it('reconnects with backoff when autoReconnect=true', () => {
    const h = makeHarness({ autoReconnect: true });
    h.socket().open();
    h.socket().serverClose(1006, 'gone');

    expect(h.timers.hasTimeout()).toBe(true);
    const socketsBefore = h.sockets.length;
    h.timers.fireNextTimeout(); // reconnect fires → opens a new socket
    expect(h.sockets.length).toBe(socketsBefore + 1);
  });

  it('disconnect from host stops everything and closes the socket', () => {
    const h = makeHarness({ autoReconnect: true });
    h.socket().open();
    h.transport.handleInbound({ type: 'disconnect' });

    expect(h.socket().closed).toBe(true);
    expect(h.timers.hasInterval()).toBe(false);
    expect(h.timers.hasTimeout()).toBe(false);
  });
});

describe('SignalTransport — resync on visibility (F10)', () => {
  it('reconnects immediately when visible and the socket is dead', () => {
    const h = makeHarness({ autoReconnect: false });
    h.socket().open();
    h.socket().serverClose(1006, 'idle-kill'); // silent-stale: socket dead

    const socketsBefore = h.sockets.length;
    h.transport.handleInbound({ type: 'visible' });
    expect(h.sockets.length).toBe(socketsBefore + 1); // new connection opened
  });

  it('reconnects immediately with autoReconnect=true and cancels the pending retry', () => {
    const h = makeHarness({ autoReconnect: true });
    h.socket().open();
    h.socket().serverClose(1006, 'idle-kill');
    expect(h.timers.hasTimeout()).toBe(true);
    h.transport.handleInbound({ type: 'visible' });
    expect(h.sockets).toHaveLength(2);
    expect(h.timers.hasTimeout()).toBe(false);
    h.transport.handleInbound({ type: 'visible' });
    expect(h.sockets).toHaveLength(2); // The replacement is still CONNECTING.
    expect(h.socket().closed).toBe(false);
  });

  it.each([2, 3])('leaves facade recovery in charge of a dead socket (state %s) and reports it once', state => {
    const h = makeHarness({ autoReconnect: false, foregroundRecovery: 'facade' });
    h.socket().open();
    h.posts.length = 0;
    h.socket().readyState = state;
    const nativeClose = h.socket().onclose;
    h.transport.handleInbound({ type: 'visible' });
    h.transport.handleInbound({ type: 'visible' });
    nativeClose?.({ code: 1006, reason: 'late native close' });
    expect(h.sockets).toHaveLength(1);
    expect(h.posts).toEqual([
      { type: 'closed', reason: 'WebSocket closed while hidden' },
      { type: 'visible_checked' }, { type: 'visible_checked' },
    ]);
    expect(h.timers.hasTimeout()).toBe(false);
    expect(h.timers.hasInterval()).toBe(false);
  });

  it.each(['facade', 'transport'] as const)('acknowledges visible without replacing CONNECTING for %s recovery', foregroundRecovery => {
    const h = makeHarness({ autoReconnect: false, foregroundRecovery });
    h.transport.handleInbound({ type: 'visible' });
    expect(h.sockets).toHaveLength(1);
    expect(h.socket().closed).toBe(false);
    expect(h.posts).toEqual([{ type: 'visible_checked' }]);
  });

  it('acknowledges visible after a native close without posting a duplicate close', () => {
    const h = makeHarness({ autoReconnect: false, foregroundRecovery: 'facade' });
    h.socket().open();
    h.posts.length = 0;
    h.socket().serverClose(1006, 'queued close');
    h.transport.handleInbound({ type: 'visible' });
    expect(h.posts).toEqual([
      { type: 'closed', reason: 'queued close' }, { type: 'visible_checked' },
    ]);
    expect(h.sockets).toHaveLength(1);
  });

  it('does nothing when visible and the socket is healthy', () => {
    const h = makeHarness();
    h.socket().open();
    const socketsBefore = h.sockets.length;
    h.transport.handleInbound({ type: 'visible' });
    expect(h.sockets.length).toBe(socketsBefore); // no new socket
  });
});

// ── model_changed forwarding ────────────────────────────────────────────────

describe('SignalTransport — model_changed', () => {
  it('forwards model_changed with the connected host/port', () => {
    const h = makeHarness();
    h.socket().open();
    h.socket().message({ type: 'model_changed' });

    expect(h.posts.find((p) => p.type === 'model_changed')).toMatchObject({
      type: 'model_changed',
      host: 'localhost',
      port: 7000,
    });
  });

  it('carries name, url and version through the worker boundary', () => {
    const h = makeHarness();
    h.socket().open();
    h.socket().message({
      type: 'model_changed',
      model: 'Fuellstation.glb',
      url: 'models/Fuellstation.glb',
      revision: '12',
    });

    // Without these three the host cannot tell WHICH model was published, and
    // its only remaining option is the page reload plan-365 removes.
    expect(h.posts.find((p) => p.type === 'model_changed')).toMatchObject({
      type: 'model_changed',
      model: 'Fuellstation.glb',
      url: 'models/Fuellstation.glb',
      revision: '12',
    });
  });

  it('recovers the url from `message` for a gateway older than plan-365', () => {
    const h = makeHarness();
    h.socket().open();
    h.socket().message({ type: 'model_changed', message: 'models/Legacy.glb' });

    const post = h.posts.find((p) => p.type === 'model_changed');
    expect(post).toMatchObject({ type: 'model_changed', url: 'models/Legacy.glb' });
    expect(post && 'revision' in post ? post.revision : undefined).toBeUndefined();
  });
});


describe('document lease transport', () => {
  it('uses the configuration from a refusal until the next document announcement', () => {
    const h = makeHarness(); const ws = h.socket(); ws.open();
    const holder = { projectId: 'p', documentId: 'a' };
    const config = { ...holder, documentId: 'b' };
    ws.message({ type: 'connect_document', generation: 1, webDocument: holder });
    const refusal = { type: 'lease_result', requestId: 'r', ok: false, reason: 'held-by-other',
      webDocument: holder, configDocument: config };
    ws.message(refusal);
    expect(h.posts).toContainEqual(refusal);
    h.transport.handleInbound({ type: 'model_gate', allowed: false, read: true, leaseId: null, document: config });
    ws.message({ type: 'data', signals: { Run: true } });
    h.transport.flush();
    ws.message({ type: 'connect_document', generation: 2, webDocument: holder });
    ws.message({ type: 'data', signals: { Run: false } });
    h.transport.flush();
    expect(h.posts.filter(p => p.type === 'delta')).toEqual([{ type: 'delta', signals: { Run: true } }]);
    h.transport.handleInbound({ type: 'disconnect' });
  });

  it('returns to same-holder reads when a later refusal reports an unbound host configuration', () => {
    const h = makeHarness(); const ws = h.socket(); ws.open();
    const holder = { projectId: 'p', documentId: 'a' };
    const refusal = { type: 'lease_result', requestId: 'r', ok: false, reason: 'seat', webDocument: holder };
    ws.message({ ...refusal, configDocument: { ...holder, documentId: 'b' } });
    ws.message({ ...refusal, requestId: 'next', configDocument: null });
    h.transport.handleInbound({ type: 'model_gate', allowed: false, read: true, leaseId: null, document: holder });
    ws.message({ type: 'data', signals: { Run: true } });
    h.transport.flush();
    expect(h.posts.filter(p => p.type === 'delta')).toEqual([{ type: 'delta', signals: { Run: true } }]);
    h.transport.handleInbound({ type: 'disconnect' });
  });

  it('counts discarded outgoing and init values without requiring feedback bindings', () => {
    const h = makeHarness(); h.socket().open();
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: null });
    h.transport.handleInbound({ type: 'outgoing', signals: { Legacy: true } });
    h.transport.handleInbound({ type: 'init_values', signals: { Unbound: 12 } });
    h.timers.fireNextTimeout();
    expect(h.posts.filter(p => p.type === 'send_dropped')).toEqual([{ type: 'send_dropped', count: 2, cause: 'gate' }]);
    h.transport.handleInbound({ type: 'disconnect' });
  });
  it('keeps lease control available while all model values are blocked', () => {
    const h = makeHarness(); const ws = h.socket(); ws.open();
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: null });
    h.transport.handleInbound({ type: 'outgoing', signals: { Run: true } });
    h.transport.handleInbound({ type: 'init_values', signals: { Ready: true } });
    ws.message({ type: 'data', signals: { Run: true } });
    h.transport.flush();
    expect(ws.framesOfType('data')).toEqual([]);
    expect(ws.framesOfType('init_values')).toEqual([]);
    expect(h.posts.filter(p => p.type === 'delta')).toEqual([]);
    h.transport.handleInbound({ type: 'lease_request', request: { type: 'lease_activate', requestId: 'a', projectId: 'p', documentId: 'd' } });
    ws.message({ type: 'lease_result', requestId: 'a', ok: true, leaseId: 'L', webDocument: null });
    expect(ws.framesOfType('lease_activate')).toHaveLength(1);
    expect(h.posts).toContainEqual({ type: 'lease_result', requestId: 'a', ok: true, leaseId: 'L', reason: undefined, webDocument: null });
    h.transport.handleInbound({ type: 'disconnect' });
  });
  it('drops buffered A values and late A frames, and labels B writes with its lease', () => {
    const h = makeHarness(); const ws = h.socket(); ws.open();
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'A' });
    ws.message({ type: 'data', leaseId: 'A', signals: { Run: true } });
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: 'A' });
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'B' });
    ws.message({ type: 'data', leaseId: 'A', signals: { Run: true } });
    h.transport.flush();
    expect(h.posts.filter(p => p.type === 'delta')).toEqual([]);
    ws.message({ type: 'data', leaseId: 'B', signals: { Run: false } });
    h.transport.flush();
    expect(h.posts.filter(p => p.type === 'delta')).toEqual([{ type: 'delta', leaseId: 'B', signals: { Run: false } }]);
    h.transport.handleInbound({ type: 'outgoing', signals: { Ready: true } });
    h.transport.handleInbound({ type: 'init_values', signals: { Ready: true } });
    expect(ws.framesOfType('data')[0].leaseId).toBe('B');
    expect(ws.framesOfType('init_values')[0].leaseId).toBe('B');
    h.transport.handleInbound({ type: 'disconnect' });
  });
});

describe('SignalTransport — leading edge (plan-2359)', () => {
  const deltas = (h: Harness) => h.posts.filter((p): p is Extract<TransportOutboundMessage, { type: 'delta' }> => p.type === 'delta');
  const open = (opts?: { leadingEdge?: boolean }) => { const h = makeHarness(opts); h.socket().open(); h.timers.advance(100); return h; };

  it('off: first data waits for the tick (unchanged)', () => {
    const h = open();
    h.socket().message({ type: 'data', signals: { A: 1 } });
    expect(deltas(h)).toHaveLength(0);
    h.timers.tickIntervals();
    expect(deltas(h)).toHaveLength(1);
  });

  it('first data after quiet is posted immediately', () => {
    const h = open({ leadingEdge: true });
    h.socket().message({ type: 'data', signals: { A: 1 } });
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1 }]);
    h.timers.tickIntervals();
    expect(deltas(h)).toHaveLength(1);
  });

  it('further data within the interval are bundled; the tick sends the last value', () => {
    const h = open({ leadingEdge: true });
    h.socket().message({ type: 'data', signals: { A: 1 } });
    h.timers.advance(5);
    h.socket().message({ type: 'data', signals: { A: 2 } });
    h.socket().message({ type: 'data', signals: { A: 3, B: true } });
    expect(deltas(h)).toHaveLength(1);
    h.timers.advance(11);
    h.timers.tickIntervals();
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1 }, { A: 3, B: true }]);
  });

  it('a data does not overtake a buffered snapshot', () => {
    const h = open({ leadingEdge: true });
    h.socket().message({ type: 'snapshot', signals: { A: 1, B: 1 } });
    expect(deltas(h)).toHaveLength(0);
    h.socket().message({ type: 'data', signals: { A: 2 } });
    expect(deltas(h)).toHaveLength(0);
    h.timers.tickIntervals();
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 2, B: 1 }]);
  });

  it('under sustained load at most one post per interval', () => {
    const h = open({ leadingEdge: true });
    const times: number[] = [];
    const origPush = h.posts.push.bind(h.posts);
    h.posts.push = (...m: TransportOutboundMessage[]) => { for (const x of m) if (x.type === 'delta') times.push(h.timers.now()); return origPush(...m); };
    for (let i = 0; i < 40; i++) {
      h.socket().message({ type: 'data', signals: { A: i } });
      h.timers.advance(4);
      if (i % 4 === 3) h.timers.tickIntervals();
    }
    expect(deltas(h).length).toBeLessThanOrEqual(11);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(16);
  });

  it('an immediate post right before a tick keeps the minimum gap; the last value follows', () => {
    const h = open({ leadingEdge: true });
    const at: number[] = [];
    const t = h.timers;
    const origPost = h.posts.push.bind(h.posts);
    h.posts.push = (...m: TransportOutboundMessage[]) => { for (const x of m) if (x.type === 'delta') at.push(t.now()); return origPost(...m); };
    h.socket().message({ type: 'data', signals: { A: 1 } }); // immediate at 100
    t.advance(1);
    h.socket().message({ type: 'data', signals: { A: 2 } }); // buffered at 101
    t.tickIntervals(); // 101: only 1 ms since the last post -> must stay buffered
    expect(deltas(h)).toHaveLength(1);
    t.advance(15);
    t.tickIntervals(); // 116: a full interval -> the buffered last value goes out
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1 }, { A: 2 }]);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(16);
  });

  it('an external flush() with leadingEdge off still sends at once', () => {
    const h = open();
    h.socket().message({ type: 'data', signals: { A: 1 } });
    h.transport.flush();
    expect(deltas(h)).toHaveLength(1);
  });

  it('a real reconnect drops buffered values, keeps leadingEdge and re-arms the gate', () => {
    const h = makeHarness({ autoReconnect: true, leadingEdge: true }); h.socket().open(); h.timers.advance(100);
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'L1' });
    h.socket().message({ type: 'data', signals: { A: 1 } }); // immediate
    h.timers.advance(1);
    h.socket().message({ type: 'data', signals: { A: 2 } }); // buffered
    expect(deltas(h)).toHaveLength(1);
    const before = h.sockets.length;
    h.socket().serverClose();
    h.timers.tickIntervals();
    expect(h.timers.fireNextTimeout()).toBe(true); // automatic reconnect
    expect(h.sockets.length).toBe(before + 1);
    const ws2 = h.socket();
    ws2.open();
    // lease was lost with the connection: nothing posted until the gate is released again
    ws2.message({ type: 'data', signals: { A: 3 } });
    expect(deltas(h)).toHaveLength(1);
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: null });
    ws2.message({ type: 'data', signals: { A: 4 } }); // no clock advance: leading edge fires at once
    h.timers.tickIntervals();
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1 }, { A: 4 }]); // A:2 dropped, A:3 gated
  });

  it.each(['close', 'disconnect', 'model_gate'])('rest state is reset by %s', how => {
    const h = open({ leadingEdge: true });
    h.socket().message({ type: 'data', signals: { A: 1 } });
    expect(deltas(h)).toHaveLength(1);
    if (how === 'close') {
      h.socket().serverClose();
    } else if (how === 'disconnect') {
      h.transport.handleInbound({ type: 'disconnect' });
      h.transport.handleInbound({ type: 'connect', settings: { url: 'ws://x/', host: 'x', port: 1, autoReconnect: false, leadingEdge: true } });
      h.socket().open();
    } else {
      h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: null });
    }
    // no clock advance: without the reset this would be buffered
    h.socket().message({ type: 'data', signals: { A: 2 } });
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1 }, { A: 2 }]);
  });

  it('settings switches in a running connection and keeps the buffer', () => {
    const h = open();
    h.socket().message({ type: 'data', signals: { A: 1 } });
    h.transport.handleInbound({ type: 'settings', leadingEdge: true });
    expect(deltas(h)).toHaveLength(0);
    h.socket().message({ type: 'data', signals: { B: 1 } }); // buffer non-empty -> merged
    expect(deltas(h)).toHaveLength(0);
    h.timers.tickIntervals();
    expect(deltas(h).map(d => d.signals)).toEqual([{ A: 1, B: 1 }]);
    h.timers.advance(16);
    h.socket().message({ type: 'data', signals: { C: 1 } });
    expect(deltas(h)).toHaveLength(2);
    h.transport.handleInbound({ type: 'settings', leadingEdge: false });
    h.timers.advance(100);
    h.socket().message({ type: 'data', signals: { D: 1 } });
    expect(deltas(h)).toHaveLength(2);
    h.timers.tickIntervals();
    expect(deltas(h)).toHaveLength(3);
  });

  it('gate and lease rules apply to the immediate post', () => {
    const h = open({ leadingEdge: true });
    h.transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'L1' });
    h.socket().message({ type: 'data', leaseId: 'other', signals: { A: 1 } });
    expect(deltas(h)).toHaveLength(0);
    h.socket().message({ type: 'data', signals: { A: 2 } });
    expect(deltas(h)).toEqual([{ type: 'delta', leaseId: 'L1', signals: { A: 2 } }]);
    h.transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: 'L1' });
    h.timers.advance(100);
    h.socket().message({ type: 'data', leaseId: 'L1', signals: { A: 3 } });
    expect(deltas(h)).toHaveLength(1);
  });
});
