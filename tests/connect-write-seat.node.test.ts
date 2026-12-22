// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalTransport, type TransportInboundMessage, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { configureConnectWriteSeat, connectWriteSeatHoldMessage, getConnectWriteSeat, requestWriteSeatTakeover, resetConnectWriteSeat,
  setConnectSeatTransport, subscribeConnectWriteSeat, updateConnectWriteSeat, updateConnectWriteSeats } from '../src/core/hmi/connect-write-seat';
import { configureDocumentLease, connectModelValuesAllowed, getConnectLease, resetConnectDocumentLease,
  announceConnectDocument, connectModelValuesReadable, CONNECT_LEASE_RETRY_INTERVAL_MS,
  setConnectLeaseTransport, transitionConnectDocument, connectLeaseHeldElsewhere, revokeConnectDocumentLease,
  LEASE_HELD_ELSEWHERE } from '../src/core/hmi/connect-document-lease';
import { CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { leaseHeldElsewhereText } from '../src/core/hmi/connect-file-texts';
import type { RVViewer } from '../src/core/rv-viewer';

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;

class Socket implements WebSocketLike {
  readyState = 1;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; }
  receive(message: unknown): void { this.onmessage?.({ data: JSON.stringify(message) }); }
}
function fixture() {
  const socket = new Socket();
  const posts: TransportOutboundMessage[] = [];
  const transport = new SignalTransport({ createSocket: () => socket, post: message => posts.push(message) });
  transport.handleInbound({ type: 'connect', settings: { url: 'ws://localhost/ws', host: 'localhost', port: 7000, autoReconnect: false } });
  socket.onopen?.({});
  socket.sent = [];
  return { socket, posts, transport };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { resetConnectWriteSeat(); resetConnectDocumentLease(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('write seat worker protocol', () => {
  it('preserves refusal attribution, seat state, capabilities and takeover results', () => {
    const { socket, posts } = fixture();
    const refused = { type: 'write_refused', count: 3, reason: 'seat', holder: 'session abc', since: '2026-11-12T13:02:00Z', generation: 2 };
    const seat = { type: 'write_seat', max: 1, used: 1, mine: false, holder: refused.holder, since: refused.since, generation: 2 };
    const result = { type: 'write_seat_takeover_result', requestId: 'take', ok: true, leaseId: 'lease', webDocument: { projectId: 'p', documentId: 'd' } };
    socket.receive({ type: 'init', capabilities: { writeSeats: true } });
    socket.receive(refused); socket.receive(seat); socket.receive(result);
    expect(posts).toContainEqual({ type: 'write_seat_capability' });
    expect(posts).toContainEqual(refused);
    expect(posts).toContainEqual({ ...seat, reason: undefined });
    expect(posts).toContainEqual({ ...result, reason: undefined });
    socket.receive({ type: 'write_refused', count: 1 });
    expect(posts.at(-1)).toMatchObject({ type: 'write_refused', reason: 'lease', count: 1 });
  });

  it('preserves hold timing in takeover refusals forwarded from the socket', () => {
    const { socket, posts } = fixture();
    const result = { type: 'write_seat_takeover_result', requestId: 'hold', ok: false,
      reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 };
    socket.receive(result);
    expect(posts.at(-1)).toMatchObject(result);
  });

  it('sends a seat request independently of the model gate', () => {
    const { socket, transport } = fixture();
    transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: null });
    const request = { type: 'write_seat_takeover', requestId: 'take', projectId: 'p', documentId: 'd' };
    transport.handleInbound({ type: 'seat_request', request });
    expect(socket.sent).toEqual([request]);
  });

  it('admits reader data and snapshots, including foreign lease tags, while dropping every outbound write path', () => {
    const { socket, transport, posts } = fixture();
    transport.handleInbound({ type: 'model_gate', allowed: false, read: true, leaseId: null });
    socket.receive({ type: 'data', signals: { Output: true }, leaseId: 'owner' });
    socket.receive({ type: 'snapshot', signals: { Input: 42 } });
    vi.advanceTimersByTime(16);
    expect(posts).toContainEqual({ type: 'delta', signals: { Output: true, Input: 42 } });
    transport.handleInbound({ type: 'outgoing', signals: { Input: 3 } });
    transport.handleInbound({ type: 'init_values', signals: { Input: 4 } });
    for (const type of ['resync_begin', 'data', 'resync_end']) {
      transport.handleInbound({ type: 'resync_request', request: { type, requestId: 'r', resyncId: 'r', signals: { Input: 5 } } });
    }
    expect(socket.sent).toEqual([]);
  });

  it('retains old gate semantics and the owner lease check', () => {
    const { socket, transport, posts } = fixture();
    transport.handleInbound({ type: 'model_gate', allowed: false, leaseId: null });
    socket.receive({ type: 'data', signals: { A: 1 } }); transport.flush();
    expect(posts.filter(p => p.type === 'delta')).toEqual([]);
    transport.handleInbound({ type: 'model_gate', allowed: true, leaseId: 'mine' });
    socket.receive({ type: 'data', signals: { A: 2 }, leaseId: 'other' }); transport.flush();
    expect(posts.filter(p => p.type === 'delta')).toEqual([]);
    socket.receive({ type: 'data', signals: { A: 3 }, leaseId: 'mine' }); transport.flush();
    expect(posts.at(-1)).toEqual({ type: 'delta', signals: { A: 3 }, leaseId: 'mine' });
    transport.handleInbound({ type: 'outgoing', signals: { A: 4 } });
    expect(socket.sent).toEqual([{ type: 'data', version: 2, signals: { A: 4 }, leaseId: 'mine' }]);
  });

  it('blocks foreign-document reader values in the worker before the main thread can respond', () => {
    const { socket, transport, posts } = fixture();
    const document = { projectId: 'p', documentId: 'a' };
    const gate = { type: 'model_gate' as const, allowed: false, read: true, leaseId: null, document };
    transport.handleInbound(gate);
    socket.receive({ type: 'connect_document', webDocument: document, generation: 1 });
    socket.receive({ type: 'data', signals: { A: 1 } }); transport.flush();
    expect(posts.at(-1)).toEqual({ type: 'delta', signals: { A: 1 } });
    posts.length = 0;
    socket.receive({ type: 'data', signals: { A: 2 } }); // Also discard the pending old batch.
    const change = { type: 'connect_document', webDocument: { ...document, documentId: 'b' }, generation: 2 };
    socket.receive(change);
    // Even an old model_gate queued on the main thread must not reopen admission.
    transport.handleInbound(gate);
    socket.receive({ type: 'snapshot', signals: { A: 3 } });
    socket.receive({ type: 'data', signals: { A: 4 } }); transport.flush();
    expect(posts).toEqual([change]);
    socket.receive({ type: 'connect_document', webDocument: document, generation: 3 });
    transport.handleInbound(gate);
    socket.receive({ type: 'data', signals: { A: 5 } }); transport.flush();
    expect(posts.at(-1)).toEqual({ type: 'delta', signals: { A: 5 } });
  });
});

describe('write seat store', () => {
  it.each([
    { takenOverAgoMs: 23000, retryAfterMs: 37000, message: 'Write seat taken over 23 s ago, available in 37 s.' },
    { takenOverAgoMs: 23999, retryAfterMs: 36001, message: 'Write seat taken over 23 s ago, available in 37 s.' },
    { takenOverAgoMs: 0, retryAfterMs: 0, message: 'Write seat taken over 0 s ago, available in 0 s.' },
  ])('formats hold ages and remaining times with floor and ceil ($takenOverAgoMs, $retryAfterMs)', ({ takenOverAgoMs, retryAfterMs, message }) => {
    expect(connectWriteSeatHoldMessage(takenOverAgoMs, retryAfterMs)).toBe(message);
  });

  it('sets the hold deadline on refusal and clears it on successful takeover', async () => {
    configureConnectWriteSeat();
    const now = Date.now();
    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'hold',
      ok: false, reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 }));
    await requestWriteSeatTakeover({});
    expect(getConnectWriteSeat()).toMatchObject({ holdUntil: now + 37000, holdTakenOverAt: now - 23000, refusedReason: 'hold' });

    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'take', ok: true }));
    await requestWriteSeatTakeover({});
    expect(getConnectWriteSeat()).toMatchObject({ mine: true, holdUntil: null, holdTakenOverAt: null, refusedReason: null });
  });

  it.each([
    { reason: 'seat-unavailable', retryAfterMs: 37000 },
    { reason: 'hold', retryAfterMs: undefined },
  ])('clears an earlier hold when the next refusal has no hold duration: %j', async result => {
    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'hold',
      ok: false, reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 }));
    await requestWriteSeatTakeover({});
    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'next', ok: false, ...result }));
    await requestWriteSeatTakeover({});
    expect(getConnectWriteSeat()).toMatchObject({ holdUntil: null, holdTakenOverAt: null });
  });

  it('clears the hold on reset', async () => {
    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'hold',
      ok: false, reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 }));
    await requestWriteSeatTakeover({});
    expect(getConnectWriteSeat().holdUntil).not.toBeNull();
    resetConnectWriteSeat();
    expect(getConnectWriteSeat()).toMatchObject({ holdUntil: null, holdTakenOverAt: null });
  });

  it('applies seat messages, ignores stale generations and accepts fail-closed status', () => {
    updateConnectWriteSeat({ type: 'write_seat', mine: false, max: 1, used: 1, holder: 'session abc', since: 'now', generation: 4 });
    expect(getConnectWriteSeat()).toMatchObject({ supported: true, mine: false, holder: 'session abc', since: 'now', generation: 4 });
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1, generation: 3 });
    expect(getConnectWriteSeat().mine).toBe(false);
    updateConnectWriteSeats({ max: 1, used: 0, generation: 5, holders: [], failClosed: 'takeover-compensation-failed' });
    expect(getConnectWriteSeat()).toMatchObject({ failClosed: true, mine: false, used: 0, holder: null });
    updateConnectWriteSeat({ type: 'write_seat', mine: false, max: 1, used: 0, generation: 6, reason: 'takeover-compensation-failed' });
    expect(getConnectWriteSeat().failClosed).toBe(true);
  });

  it('adopts the lease on takeover and releases it on the current lease transport', async () => {
    const document = { projectId: 'p', documentId: 'd' };
    configureDocumentLease(true); configureConnectWriteSeat();
    const lease = vi.fn(async (request: { type: string }) => ({ type: 'lease_result' as const, requestId: 'l',
      ok: request.type === 'lease_release', reason: 'seat', webDocument: document }));
    setConnectLeaseTransport(lease);
    await transitionConnectDocument(document);
    const takeover = vi.fn(async () => ({ type: 'write_seat_takeover_result' as const, requestId: 'take', ok: true, leaseId: 'new', webDocument: document }));
    setConnectSeatTransport(takeover);
    await requestWriteSeatTakeover(document);
    expect(takeover).toHaveBeenCalledWith({ type: 'write_seat_takeover', ...document });
    expect(getConnectWriteSeat().mine).toBe(true);
    expect(getConnectLease()).toMatchObject({ leaseId: 'new', document, webDocument: document, error: null, switching: false });
    expect(connectModelValuesAllowed()).toBe(true);
    await transitionConnectDocument(null);
    expect(lease).toHaveBeenLastCalledWith({ type: 'lease_release', leaseId: 'new' });
  });

  it('takes over a lease held elsewhere on a CONNECT without write seats, through the registry command', async () => {
    const document = { projectId: 'p', documentId: 'd' };
    configureDocumentLease(true);
    const lease = vi.fn(async (request: { type: string }) => ({ type: 'lease_result' as const, requestId: 'l',
      ok: request.type === 'lease_release', reason: 'held-by-other', holder: 'tab 2', since: '2026-12-08T10:05:00Z', webDocument: document }));
    setConnectLeaseTransport(lease);
    await transitionConnectDocument(document);
    ensureConnectCommandsRegistered();
    expect(getConnectWriteSeat().supported).toBe(false);
    expect(getConnectLease()).toMatchObject({ error: LEASE_HELD_ELSEWHERE, holder: 'tab 2' });
    expect(connectLeaseHeldElsewhere()).toBe(true);
    expect(leaseHeldElsewhereText(LEASE_HELD_ELSEWHERE, 'tab 2', null)).toBe('CONNECT is controlled by another browser session (tab 2).');
    expect(commandRegistry.enabled(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, {}, viewer)).toBe(true);
    const takeover = vi.fn(async () => ({ type: 'write_seat_takeover_result' as const, requestId: 'take', ok: true, leaseId: 'new', webDocument: document }));
    setConnectSeatTransport(takeover);
    const result = await commandRegistry.execute(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, {}, { origin: 'mcp', viewer });
    expect(result.ok).toBe(true);
    // Without an explicit document the command takes over the document this tab wants, never another one.
    expect(takeover).toHaveBeenCalledWith({ type: 'write_seat_takeover', ...document });
    expect(getConnectWriteSeat()).toMatchObject({ supported: false, mine: false });
    expect(getConnectLease()).toMatchObject({ leaseId: 'new', document, error: null, holder: null });
    expect(connectModelValuesAllowed()).toBe(true);
    expect(commandRegistry.enabled(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, {}, viewer)).not.toBe(true);
    // The displaced session becomes a reader of the same document.
    revokeConnectDocumentLease();
    await vi.advanceTimersByTimeAsync(0);
    expect(getConnectLease()).toMatchObject({ leaseId: null, error: LEASE_HELD_ELSEWHERE, holder: 'tab 2' });
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it('does not notify on an unchanged status poll, but detects holder changes', () => {
    const seats = { max: 2, used: 2, generation: 2, holders: [
      { id: 'a', kind: 'web', since: 'now' }, { id: 'b', kind: 'web', since: 'then' },
    ] };
    updateConnectWriteSeats(seats);
    const snapshot = getConnectWriteSeat();
    const changed = vi.fn(); const unsubscribe = subscribeConnectWriteSeat(changed);
    try {
      updateConnectWriteSeats({ ...seats, holders: seats.holders.map(h => ({ ...h })) });
      expect(getConnectWriteSeat()).toBe(snapshot);
      expect(changed).not.toHaveBeenCalled();
      updateConnectWriteSeats({ ...seats, holders: [seats.holders[0], { ...seats.holders[1], since: 'later' }] });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });

  it('a successful current lease activation acquires the seat and clears fail-closed state', async () => {
    configureDocumentLease(true); configureConnectWriteSeat();
    updateConnectWriteSeats({ max: 1, used: 0, generation: 4, holders: [], failClosed: true });
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: true, leaseId: 'L' }));
    await transitionConnectDocument({ projectId: 'p', documentId: 'a' });
    expect(getConnectWriteSeat()).toMatchObject({ mine: true, failClosed: false, refusedReason: null });
  });
});

describe('reader admission and stale socket messages', () => {
  const document = { projectId: 'p', documentId: 'a' };
  function facade() {
    const stream = new WebSocketRealtimeInterface();
    stream.setProviderProvenanceEnabled(false);
    const posts: TransportInboundMessage[] = [];
    const internal = stream as unknown as {
      _port: { postMessage(message: TransportInboundMessage): void };
      pendingIncoming: Map<string, boolean | number>;
      handleTransportMessage(message: TransportOutboundMessage): void;
    };
    internal._port = { postMessage: message => posts.push(message) };
    return { stream, posts, pending: internal.pendingIncoming,
      deliver: (message: TransportOutboundMessage) => internal.handleTransportMessage(message) };
  }

  it('drops admission and posts model_gate synchronously, restores same-document reads, and retries normally', async () => {
    configureDocumentLease(true);
    const lease = vi.fn(async () => ({ type: 'lease_result' as const, requestId: 'r', ok: false,
      reason: 'seat', webDocument: document }));
    setConnectLeaseTransport(lease);
    await transitionConnectDocument(document);
    const { stream, posts, pending, deliver } = facade();
    stream.setDocumentLeaseGate(true, false, null, true); posts.length = 0;
    deliver({ type: 'connect_document', webDocument: document, generation: 1 });
    expect(connectModelValuesReadable()).toBe(true);
    expect(posts).toEqual([]);
    deliver({ type: 'delta', signals: { A: 1 } });
    expect(pending.size).toBe(1);
    deliver({ type: 'connect_document', webDocument: { ...document, documentId: 'b' }, generation: 2 });
    expect(connectModelValuesReadable()).toBe(false);
    expect(posts[0]).toMatchObject({ type: 'model_gate', allowed: false, read: false });
    deliver({ type: 'delta', signals: { A: 2 } });
    expect(pending.size).toBe(0);
    deliver({ type: 'connect_document', webDocument: document, generation: 3 });
    expect(connectModelValuesReadable()).toBe(true);
    expect(posts.at(-1)).toMatchObject({ type: 'model_gate', read: true });
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS);
    expect(lease).toHaveBeenCalledTimes(2);
  });

  it('a lease refusal turns a displaced owner into a reader on a CONNECT without write seats', async () => {
    configureDocumentLease(true);
    let owned = true;
    const lease = vi.fn(async () => owned
      ? { type: 'lease_result' as const, requestId: 'r', ok: true, leaseId: 'old', webDocument: document }
      : { type: 'lease_result' as const, requestId: 'r', ok: false, reason: 'held-by-other', holder: 'tab 2', webDocument: document });
    setConnectLeaseTransport(lease);
    await transitionConnectDocument(document);
    expect(getConnectLease().leaseId).toBe('old');
    owned = false;
    const { stream, deliver } = facade();
    (stream as unknown as { connectOwned: boolean }).connectOwned = true;
    deliver({ type: 'write_refused', count: 1, reason: 'lease', holder: 'tab 2' } as TransportOutboundMessage);
    await vi.advanceTimersByTimeAsync(0);
    expect(getConnectLease()).toMatchObject({ leaseId: null, error: LEASE_HELD_ELSEWHERE, holder: 'tab 2' });
    expect(connectModelValuesAllowed()).toBe(false);
  });

  it('ignores stale write_refused and write_seat after takeover, but keeps legacy refusal behaviour', async () => {
    configureDocumentLease(true); configureConnectWriteSeat();
    const { deliver } = facade();
    deliver({ type: 'write_seat', mine: false, max: 1, used: 1, generation: 1 });
    setConnectSeatTransport(async () => {
      updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1, generation: 2 });
      return { type: 'write_seat_takeover_result', requestId: 'r', ok: true, leaseId: 'new', webDocument: document };
    });
    await requestWriteSeatTakeover(document);
    deliver({ type: 'write_refused', reason: 'seat', count: 1, generation: 1 });
    deliver({ type: 'write_seat', mine: false, max: 1, used: 1, generation: 1 });
    expect(getConnectWriteSeat().mine).toBe(true);
    expect(getConnectLease().leaseId).toBe('new');
    deliver({ type: 'write_refused', reason: 'seat', count: 1 });
    expect(getConnectWriteSeat().mine).toBe(false);
    expect(getConnectLease().leaseId).toBeNull();
  });

  it('leaves owner admission unchanged by document announcements', async () => {
    configureDocumentLease(true);
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: true, leaseId: 'L', webDocument: document }));
    await transitionConnectDocument(document);
    announceConnectDocument({ ...document, documentId: 'b' });
    expect(getConnectLease().webDocument).toEqual(document);
    expect(connectModelValuesAllowed()).toBe(true);
  });

  it('keeps host-configuration readers from writing when another session holds the seat', () => {
    configureDocumentLease(true);
    updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'other', max: 1, used: 1, generation: 2 });
    const { stream, posts, deliver } = facade();
    stream.setDocumentLeaseGate(true, false, null, true); posts.length = 0;
    deliver({ type: 'connect_document', webDocument: null, generation: 2 });
    expect(posts).toEqual([]);
  });
});
