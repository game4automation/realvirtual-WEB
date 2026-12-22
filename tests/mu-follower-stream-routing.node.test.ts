// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { sealModelMessage, deriveModelKey } from '../src/core/multiuser/rv-mu-crypto';
import { withFollowerJoinRetry } from '../src/core/multiuser/rv-mu-follower-join-retry';
import { createWebSocketTransport } from '../src/core/multiuser/rv-mu-ws-transport';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { installFakeWebSocket } from './helpers/fake-websocket';
import { muFakeClock } from './helpers/mu-fake-clock';
import { modelStreamRelay, streamIdle } from './helpers/mu-model-stream-relay';
import { MuTestSender, deliverMu } from './helpers/mu-test-sender';

afterEach(() => { vi.unstubAllGlobals(); _resetFollowerBootForTests(null); });

describe('stream chunks never enter the regular follower model queues', () => {
  it.each([false, true])('discards chunks between snapshots without epoch/sequence consumption (encrypted=%s)', async encrypted => {
    _resetFollowerBootForTests(true);
    const onInvalid = vi.fn(), sessionKey = new Uint8Array(32).fill(42);
    const f = muApplierFixture({ options: { onProblem: onInvalid, ...(encrypted ? { plaintext: false, sessionKey } : {}) } });
    const sender = new MuTestSender({ plaintext: !encrypted, key: sessionKey });
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      const snap1 = await sender.snapshot(), snap2 = await sender.snapshot();
      const rev = 'a'.repeat(64), key = await deriveModelKey(new Uint8Array(32).fill(17), rev);
      const head = { type: 'model_chunk', cls: 'reliable', epoch: 'AAAAAAAAAAAAAAAAAAAAAA', epochNo: 999, seq: 999, target: 'self' } as const;
      const chunk = { v: 2, type: 'model_chunk', simTime: 0, rev, index: 0, total: 1, byteLength: 1, bytes: 'AQ==' } as const;
      const envelope = await sealModelMessage(key, rev, head, chunk);
      expect((await deliverMu(snap1, f.applier))[0]).toBe(true);
      expect(await (encrypted ? f.applier.ingest(envelope) : f.applier.ingestPlain(head, chunk))).toBe(false);
      expect((await deliverMu(snap2, f.applier))[0]).toBe(true);
      f.frame(); expect(onInvalid).not.toHaveBeenCalled();
      expect(f.applier.hostEpoch?.epoch).toBe(snap2.head.epoch);
      expect((await deliverMu(await sender.driveSync([{ a: '#drive', p: 2, s: 0 }]), f.applier))[0]).toBe(true);
      key.fill(0);
    } finally { f.dispose(); }
  });
});

describe('regular follower join after the observer close deadline', () => {
  async function fixture() {
    const ws = installFakeWebSocket(), clock = muFakeClock(), failed = vi.fn(), messages = vi.fn();
    const factory = withFollowerJoinRetry(createWebSocketTransport, failed, clock);
    const transport = factory('wss://relay.invalid/multiuser'); transport.onMessage(messages);
    const opening = transport.open(); ws.last.open(); await opening;
    const join = JSON.stringify({ type: 'room_join', role: 'follower', roomKey: 'key', joinCode: 'ROOM01' });
    transport.send(join);
    return { ws, clock, failed, messages, transport, join };
  }

  it('retries exactly once after 1 second on a fresh socket, then reports Session is full', async () => {
    const f = await fixture();
    try {
      f.ws.last.message({ type: 'error', code: 'room_full' });
      expect(f.ws.instances[0].close).toHaveBeenCalled(); expect(f.failed).not.toHaveBeenCalled();
      f.clock.advance(999); expect(f.ws.instances).toHaveLength(1);
      f.clock.advance(1); expect(f.ws.instances).toHaveLength(2); f.ws.last.open(); await streamIdle();
      expect(f.ws.last.sent[0]).toEqual(JSON.parse(f.join));
      f.ws.last.message({ type: 'error', code: 'room_full' });
      expect(f.failed).toHaveBeenCalledExactlyOnceWith('Session is full');
      f.clock.advance(10_000); expect(f.ws.instances).toHaveLength(2); expect(f.clock.pending()).toBe(0);
      expect(f.messages).not.toHaveBeenCalled(); expect(f.ws.last.close).toHaveBeenCalled();
    } finally { f.transport.close(); }
  });

  it('forwards a fresh room identity and snapshot when the retry succeeds', async () => {
    const f = await fixture();
    try {
      f.ws.last.message({ type: 'error', code: 'room_full' }); f.clock.advance(1000);
      f.ws.last.open(); await streamIdle();
      f.ws.last.message({ type: 'room_state', selfId: 'fresh-follower', players: [] });
      f.ws.last.message({ type: 'state_snapshot', seq: 1 });
      expect(f.messages.mock.calls.map(([raw]) => JSON.parse(raw).type)).toEqual(['room_state', 'state_snapshot']);
      expect(f.failed).not.toHaveBeenCalled(); expect(f.clock.pending()).toBe(0);
    } finally { f.transport.close(); }
  });

  it('cancels the scheduled retry on leave/new boot', async () => {
    const f = await fixture();
    f.ws.last.message({ type: 'error', code: 'room_full' }); f.transport.close();
    f.clock.advance(1000); expect(f.ws.instances).toHaveLength(1); expect(f.clock.pending()).toBe(0);
    expect(f.failed).not.toHaveBeenCalled();
  });

  it('reports other relay errors immediately without retrying', async () => {
    const f = await fixture();
    f.ws.last.message({ type: 'error', code: 'invalid_room', message: 'Session expired' });
    expect(f.failed).toHaveBeenCalledExactlyOnceWith('Session expired'); expect(f.clock.pending()).toBe(0);
  });

  it('joins at the participant limit after the observer close deadline and delayed relay removal', async () => {
    const f = await modelStreamRelay(new Uint8Array([1, 2, 3]));
    f.limitMembers(1); f.delayClose(3500);
    const receiver = f.start(), failed = vi.fn(), messages = vi.fn();
    const factory = withFollowerJoinRetry(url => createWebSocketTransport(url, { WebSocketImpl: f.WebSocketImpl }), failed, f.clock);
    let follower: ReturnType<typeof createWebSocketTransport> | undefined;
    try {
      await streamIdle(); await f.step(0); await f.step(67);
      await f.step(2999); expect(receiver.settled).not.toHaveBeenCalled();
      await f.step(1); await receiver.result;
      expect(f.sockets.size).toBe(1); // Actual close at 3567; bounded wait ended at 3067.
      follower = factory('wss://relay.invalid/multiuser'); follower.onMessage(messages);
      await follower.open();
      follower.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: 'ROOM01', roomKey: 'test-room-key', name: 'Guest' }));
      expect(f.all).toHaveLength(2); expect(messages).not.toHaveBeenCalled();
      await f.step(999); expect(f.all).toHaveLength(2); expect(f.sockets.size).toBe(0);
      await f.step(1); expect(f.all).toHaveLength(3);
      expect(JSON.parse(messages.mock.calls[0][0])).toMatchObject({ type: 'room_state', selfId: 'observer-3' });
      expect(f.all[2].sent[0]).toMatchObject({ role: 'follower' }); expect(failed).not.toHaveBeenCalled();
    } finally { follower?.close(); f.dispose(); }
  });
});
