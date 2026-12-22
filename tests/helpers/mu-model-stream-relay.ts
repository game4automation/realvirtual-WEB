// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { setImmediate } from 'node:timers/promises';
import { vi } from 'vitest';
import { FakeWebSocket } from './fake-websocket';
import { muFakeClock } from './mu-fake-clock';
import { muLeaderFixture } from './mu-leader-fixture';
import { MuModelStreamLeader } from '../../src/core/multiuser/rv-mu-model-stream-leader';
import { MuPresenceLeader } from '../../src/core/multiuser/rv-mu-presence-leader';
import { deriveModelKey, openModelMessage, sha256 } from '../../src/core/multiuser/rv-mu-crypto';
import { receiveModelStream, type ModelStreamReceiverOptions } from '../../src/core/multiuser/rv-mu-model-stream-receiver';
import type { MuEnvelope, PeerState } from '../../src/core/multiuser/rv-mu-protocol';

export const STREAM_SECRET = new Uint8Array(32).fill(17);
export const STREAM_ROOM_KEY = 'test-room-key';
export const STREAM_SERVER = 'wss://relay.invalid/multiuser';
export const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
/** Drain real crypto/import work without advancing the deterministic protocol timers. */
export async function streamIdle() { for (let i = 0; i < 12; i++) await setImmediate(); }

/** In-memory relay routing real publisher/stream/presence messages to browser-event WebSockets. */
export async function modelStreamRelay(bytes: Uint8Array, revision?: string) {
  const clock = muFakeClock(), host = muLeaderFixture();
  const rev = revision ?? hex(await sha256(bytes, { backend: 'js' }));
  const key = await deriveModelKey(STREAM_SECRET, rev, { backend: 'js' });
  const sockets = new Map<string, FakeWebSocket>(), all: FakeWebSocket[] = [];
  const chunks: MuEnvelope[] = [], peers: Array<{ id: string; at: number; inner: PeerState; seq: number }> = [];
  let presence: MuPresenceLeader;
  let dropAck = false, observerFull = false, closeDelay: number | null = 0, capacity = Infinity;
  let route: (frame: MuEnvelope) => MuEnvelope | null = frame => frame;
  const publisher = host.start({ plaintext: false, sessionKey: new Uint8Array(32).fill(9), backend: 'js',
    onEpoch: () => presence?.onEpoch() }, {
    state: 'open', open: async () => {}, close() {}, onMessage: () => () => {}, onStateChange: () => () => {},
    send(raw) {
      const envelope = JSON.parse(raw) as MuEnvelope;
      if (envelope.type !== 'model_chunk') return; // Observers receive no broadcasts or snapshot requests.
      chunks.push(envelope);
      const frame = route(envelope);
      if (frame) sockets.get(envelope.target!)?.message(frame);
    },
  });
  const leader = new MuModelStreamLeader({ backend: 'js', now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    send: (chunk, target, modelKey, valid) => publisher.emitModelChunk(chunk, target, modelKey, valid) });
  await leader.provide(bytes.slice(), rev, STREAM_SECRET);
  presence = new MuPresenceLeader({ key: new Uint8Array(32).fill(9), backend: 'js', hostColor: '#1e88ff',
    resolves: () => true, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    currentEpoch: () => publisher.currentEpoch,
    emit: (inner, target) => publisher.emitPresence(inner, target), model: leader });
  const roster = () => presence.setRoster('host', [{ id: 'host', role: 'host', name: 'Host' },
    ...[...sockets.keys()].map(id => ({ id, role: 'observer', name: 'Guest' }))]);
  roster(); await publisher.settled();
  class Socket extends FakeWebSocket {
    readonly id: string;
    constructor(url: string) {
      super(url); this.id = `observer-${all.length + 1}`; all.push(this);
      this.send.mockImplementation(raw => {
        const frame = JSON.parse(raw); this.sent.push(frame);
        if (frame.type === 'room_join') {
          if (observerFull || sockets.size >= capacity) { this.message({ type: 'error', code: 'room_full' }); return; }
          sockets.set(this.id, this); roster();
          this.message({ type: 'room_state', selfId: this.id, players: [{ id: 'host', role: 'host' }] });
        } else if (frame.type === 'peer_state') {
          void openModelMessage(key, rev, frame, { backend: 'js' }).then(inner => {
            if (inner.type !== 'peer_state') throw new Error('Expected peer');
            peers.push({ id: this.id, at: clock.now(), inner, seq: frame.seq });
            if (!dropAck || inner.model?.have === -1) presence.ingest({ ...frame, from: this.id, fromRole: 'observer' });
          });
        }
      });
      this.close.mockImplementation(() => {
        if (this.readyState >= FakeWebSocket.CLOSING) return;
        this.readyState = FakeWebSocket.CLOSING;
        const joined = sockets.has(this.id);
        const done = () => { sockets.delete(this.id); roster(); this.serverClose(1000); };
        if (!joined || closeDelay === 0) done(); else if (closeDelay !== null) clock.setTimeout(done, closeDelay);
      });
      queueMicrotask(() => this.open());
    }
  }
  const WebSocketImpl = Socket as unknown as new (url: string) => WebSocket;
  return {
    clock, host, leader, publisher, presence, rev, key, all, sockets, chunks, peers, WebSocketImpl,
    setRoute(fn: typeof route) { route = fn; }, dropAcks(value = true) { dropAck = value; },
    rejectObserverJoin() { observerFull = true; },
    limitMembers(value: number) { capacity = value; },
    delayClose(value: number | null) { closeDelay = value; },
    async step(ms = 67) { clock.advance(ms); await streamIdle(); clock.advance(0); await streamIdle(); },
    start(extra: Partial<ModelStreamReceiverOptions> = {}) {
      const allocated: Uint8Array<ArrayBuffer>[] = [], progress: number[] = [];
      const options: ModelStreamReceiverOptions = { secret: STREAM_SECRET, roomKey: STREAM_ROOM_KEY, backend: 'js',
        WebSocketImpl, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
        allocate: size => { const data = new Uint8Array(size); allocated.push(data); return data; },
        onProgress: (received, total) => progress.push(Math.floor(received * 100 / total)), ...extra };
      const result = receiveModelStream({ server: STREAM_SERVER, joinCode: 'ROOM01', name: 'Guest', revision: rev }, options);
      const settled = vi.fn(); void result.then(data => settled({ data }), error => settled({ error: error.message }));
      return { result, settled, allocated, progress };
    },
    dispose() { for (const ws of all) ws.serverClose(1000); presence.dispose(); leader.dispose(); host.dispose(); key.fill(0); },
  };
}
