// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { b64uEncode, deriveModelKey, openModelMessage, sealModelMessage, sha256, type MuCryptoOptions } from './rv-mu-crypto';
import { decodeModelBytes, isModelRevision, validModelChunk } from './rv-mu-model-data';
import { MU_MODEL_LIMITS as L, type MuEnvelope } from './rv-mu-protocol';
import { MU_HEARTBEAT_INTERVAL_MS, MU_HEARTBEAT_MESSAGE, relayWebSocketUrl } from './rv-mu-ws-transport';

export interface ModelStreamSource { server: string; joinCode: string; name: string; revision: string }
export interface ModelStreamReceiverOptions extends MuCryptoOptions {
  secret: Uint8Array;
  roomKey: string;
  signal?: AbortSignal;
  isCurrent?(): boolean;
  onProgress?(received: number, total: number): void;
  WebSocketImpl?: new (url: string) => WebSocket;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Allocation seam: called once, after authenticated size/schema validation. */
  allocate?: (size: number) => Uint8Array<ArrayBuffer>;
}

/** One connection, one revision. Never uses the snapshot/epoch acceptor or a signal writer. */
export async function receiveModelStream(source: ModelStreamSource, options: ModelStreamReceiverOptions): Promise<ArrayBuffer> {
  if (!isModelRevision(source.revision) || !source.joinCode || !/^wss?:\/\//i.test(source.server)) {
    throw new Error('The invitation link is incomplete.');
  }
  const now = options.now ?? (() => performance.now());
  const set = options.setTimer ?? setTimeout;
  const clear = options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const timers = new Set<unknown>();
  const later = (cb: () => void, ms: number) => {
    const handle = set(() => { timers.delete(handle); cb(); }, ms); timers.add(handle); return handle;
  };
  const cancel = (handle: unknown) => { if (handle !== undefined) { clear(handle); timers.delete(handle); } };
  let socket: WebSocket | undefined, key: Uint8Array | undefined, buffer: Uint8Array<ArrayBuffer> | undefined;
  let verified: ArrayBuffer | undefined, cancelled = false;
  let selfId = '', hostId = '', have = -1, total = 0, seq = 0, lastSent = -Infinity, progressAt = now();
  let ackTimer: unknown, ackBusy = false, dirty = false, ended = false, completing = false, closed = false;
  let heartbeatStarted = false;
  let closeDone: (() => void) | undefined;
  let resolve!: (bytes: ArrayBuffer) => void, reject!: (error: Error) => void;
  const result = new Promise<ArrayBuffer>((yes, no) => { resolve = yes; reject = no; });
  // Attach before key derivation: cancellation cannot leave an unhandled rejection.
  void result.catch(() => {});
  const fail = (message: string) => {
    if (ended) return;
    ended = true; buffer?.fill(0); buffer = undefined; key?.fill(0); key = undefined;
    for (const handle of timers) clear(handle); timers.clear();
    try { socket?.close(1000); } catch { /* Already closing. */ }
    reject(new Error(message));
  };
  const abort = () => { cancelled = true; fail('The model transfer was cancelled.'); };
  const current = () => !ended && !options.signal?.aborted && (options.isCurrent?.() ?? true);
  const finish = async () => {
    if (completing || !buffer || ended) return;
    completing = true;
    try {
      const digest = await sha256(buffer, options);
      if (!current()) { abort(); return; }
      if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== source.revision) {
        fail('Model check failed'); return;
      }
      verified = buffer.buffer; buffer = undefined; // Ownership passes only after verification and close.
      ended = true; resolve(verified);
    } catch { fail('Model check failed'); }
  };
  const scheduleAck = () => {
    dirty = true;
    if (ended || ackBusy || ackTimer !== undefined || !selfId) return;
    ackTimer = later(() => { ackTimer = undefined; void sendAck(); }, Math.max(0, lastSent + 67 - now()));
  };
  const sendAck = async () => {
    if (!current() || !key || !socket || !dirty) { if (!current()) abort(); return; }
    ackBusy = true; dirty = false;
    const sentHave = have;
    try {
      const envelope = await sealModelMessage(key, source.revision, {
        type: 'peer_state', cls: 'latest', stream: 'peer', epoch: 'AAAAAAAAAAAAAAAAAAAAAA', epochNo: 0, seq: ++seq,
      }, { v: 2, type: 'peer_state', simTime: 0, selfId, model: { rev: source.revision, have: sentHave } }, options);
      if (!current()) { abort(); return; }
      socket.send(JSON.stringify(envelope)); lastSent = now();
      if (total && sentHave === total - 1) await finish();
    } catch { fail('Connection too slow'); }
    finally { ackBusy = false; if (dirty && !ended) scheduleAck(); }
  };
  let tail = Promise.resolve();
  const heartbeat = () => {
    if (!current()) { if (!ended) abort(); return; }
    try { if (socket?.readyState === 1) socket.send(MU_HEARTBEAT_MESSAGE); }
    catch { fail('Connection too slow'); return; }
    later(heartbeat, MU_HEARTBEAT_INTERVAL_MS);
  };
  const message = async (raw: string) => {
    if (!current()) { abort(); return; }
    const frame = JSON.parse(raw);
    if (typeof frame.ct === 'string' && frame.type !== 'model_chunk') throw new Error('Unexpected encrypted content');
    if (frame.type === 'error') {
      fail(/room_full|session_full|room full|session is full/i.test(`${frame.code} ${frame.message}`)
        ? 'Session is full' : 'Connection too slow'); return;
    }
    if (frame.type === 'host_state' && frame.state !== 'present') { fail('Leader disconnected'); return; }
    if (frame.type === 'room_leave' && (frame.role === 'host' || (hostId && (frame.id === hostId || frame.playerId === hostId)))) { fail('Leader disconnected'); return; }
    if (frame.type === 'room_state') {
      if (!heartbeatStarted && Array.isArray(frame.features) && frame.features.includes('heartbeat')) {
        heartbeatStarted = true; later(heartbeat, MU_HEARTBEAT_INTERVAL_MS);
      }
      if (Array.isArray(frame.players) && !frame.players.some((p: { role?: string }) => p.role === 'host')) {
        fail('Leader disconnected'); return;
      }
      hostId = frame.players?.find((p: { role?: string }) => p.role === 'host')?.id ?? hostId;
      if (!selfId && typeof frame.selfId === 'string' && frame.selfId) { selfId = frame.selfId; scheduleAck(); }
      return;
    }
    if (frame.type !== 'model_chunk') return;
    if (!selfId || completing) return;
    const inner = await openModelMessage(key!, source.revision, frame as MuEnvelope, options);
    if (!current()) { abort(); return; }
    if (inner.type !== 'model_chunk' || frame.target !== selfId || !validModelChunk(inner)) throw new Error('Invalid model');
    if (buffer && (inner.total !== total || inner.byteLength !== buffer.length)) throw new Error('Inconsistent model');
    if (inner.index <= have) { scheduleAck(); return; }
    // Do not retain gaps. The leader retries have+1 after a lost cumulative acknowledgement.
    if (inner.index !== have + 1) { scheduleAck(); return; }
    if (!buffer) { total = inner.total; buffer = (options.allocate ?? (size => new Uint8Array(size)))(inner.byteLength); }
    const bytes = decodeModelBytes(inner.bytes);
    try { buffer.set(bytes, inner.index * L.chunkBytes); } finally { bytes.fill(0); }
    have = inner.index; progressAt = now();
    options.onProgress?.(Math.min(buffer.length, (have + 1) * L.chunkBytes), buffer.length);
    scheduleAck();
  };
  const watch = () => {
    if (!current()) { abort(); return; }
    if (now() - progressAt >= L.stallMs) { fail('Connection too slow'); return; }
    later(watch, Math.min(100, L.stallMs - (now() - progressAt)));
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  globalThis.addEventListener?.('pagehide', abort, { once: true });
  try {
    if (!current()) abort();
    else {
      later(watch, 100);
      const secret = options.secret.slice();
      try {
        const derived = await deriveModelKey(secret, source.revision, options);
        if (ended) derived.fill(0); else key = derived;
      } finally { secret.fill(0); }
      if (current()) {
        socket = new (options.WebSocketImpl ?? WebSocket)(relayWebSocketUrl(source.server));
        socket.onopen = () => {
          try { socket!.send(JSON.stringify({ type: 'room_join', role: 'observer', joinCode: source.joinCode,
            roomKey: options.roomKey, name: source.name })); } catch { fail('Connection too slow'); }
        };
        socket.onmessage = event => {
          if (typeof event.data !== 'string' || ended) return;
          const raw = event.data;
          if (raw.length > Math.ceil(L.maxCiphertextBytes * 4 / 3) + 2048) { fail('Model check failed'); return; }
          tail = tail.then(() => message(raw)).catch(() => fail('Model check failed'));
        };
        socket.onerror = () => fail('Connection too slow');
        socket.onclose = () => { closed = true; closeDone?.(); if (!ended) fail('Connection too slow'); };
      } else if (!ended) abort();
    }
    return await result;
  } catch {
    fail('Connection too slow');
    return await result;
  } finally {
    ended = true;
    for (const handle of timers) clear(handle); timers.clear(); cancel(ackTimer);
    key?.fill(0); key = undefined; buffer?.fill(0); buffer = undefined;
    if (socket) {
      // Transport.close() reports a local state. Only the browser close event releases the slot.
      await new Promise<void>(done => {
        let timeout: unknown;
        closeDone = () => { cancel(timeout); done(); };
        if (closed) { done(); return; }
        timeout = later(done, 3000);
        try { socket!.close(1000); } catch { /* Still wait for close or the deadline. */ }
      });
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket = undefined;
    }
    for (const handle of timers) clear(handle); timers.clear();
    options.signal?.removeEventListener('abort', abort);
    globalThis.removeEventListener?.('pagehide', abort);
    if (verified && (cancelled || options.signal?.aborted || options.isCurrent?.() === false)) {
      new Uint8Array(verified).fill(0); verified = undefined;
      throw new Error('The model transfer was cancelled.');
    }
    verified = undefined;
  }
}
