// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as muCrypto from '../src/core/multiuser/rv-mu-crypto';
import { aesGcmEncrypt, b64uDecode, b64uEncode, openModelMessage, sealModelMessage } from '../src/core/multiuser/rv-mu-crypto';
import { encodeModelBytes } from '../src/core/multiuser/rv-mu-model-data';
import { MU_MODEL_LIMITS as L, type ModelChunk, type MuEnvelope } from '../src/core/multiuser/rv-mu-protocol';
import { modelStreamRelay, streamIdle, STREAM_SECRET } from './helpers/mu-model-stream-relay';

const data = (chunks = 10) => Uint8Array.from({ length: chunks * L.chunkBytes - 13 }, (_, i) => i % 251);
afterEach(() => { vi.restoreAllMocks(); });
async function complete(f: Awaited<ReturnType<typeof modelStreamRelay>>, receiver: ReturnType<typeof f.start>) {
  for (let i = 0; i < 20 && !receiver.settled.mock.calls.length; i++) await f.step();
  expect(receiver.settled).toHaveBeenCalled();
  return receiver.result;
}
async function injected(f: Awaited<ReturnType<typeof modelStreamRelay>>, chunk: ModelChunk) {
  return sealModelMessage(f.key, f.rev, { type: 'model_chunk', cls: 'reliable', epoch: 'AAAAAAAAAAAAAAAAAAAAAA',
    epochNo: 0, seq: 100, target: 'observer-1' }, chunk, { backend: 'js' });
}

describe('P4 observer receiver with the real leader, publisher and presence boundary', () => {
  it('receives without any snapshot, allocates once, sends only model state and releases all resources', async () => {
    const bytes = data(), f = await modelStreamRelay(bytes), r = f.start();
    try {
      await streamIdle(); await f.step(0);
      expect(f.chunks).toHaveLength(4); expect(r.progress).toHaveLength(4);
      expect(f.peers[0].inner).toMatchObject({ selfId: 'observer-1', model: { have: -1, rev: f.rev } });
      expect(new Uint8Array(await complete(f, r))).toEqual(bytes);
      expect(r.allocated).toHaveLength(1); expect(r.progress.at(-1)).toBe(100);
      expect(f.peers.at(-1)!.inner.model!.have).toBe(9);
      for (const peer of f.peers) { expect(peer.inner.pose).toBeUndefined(); expect(peer.inner.selection).toBeUndefined(); }
      expect(f.peers.map(p => p.seq)).toEqual(f.peers.map((_, i) => i + 1));
      expect(f.all[0].sentTypes().every(type => ['room_join', 'peer_state'].includes(type))).toBe(true);
      expect(f.all[0].sent[0]).toMatchObject({ role: 'observer', joinCode: 'ROOM01', roomKey: 'test-room-key', name: 'Guest' });
      expect(f.sockets.size).toBe(0); expect(f.leader.active).toBe(0); expect(f.clock.pending()).toBe(0);
      expect(f.all[0].onmessage).toBeNull(); expect(STREAM_SECRET.every(b => b === 17)).toBe(true);
    } finally { f.dispose(); }
  });

  it('keeps ack sequence and contiguous bytes across a leader epoch change', async () => {
    const bytes = data(), f = await modelStreamRelay(bytes), r = f.start();
    try {
      await streamIdle(); await f.step(0); const old = f.chunks[0].epoch;
      f.publisher.reset(); await f.publisher.settled();
      expect(new Uint8Array(await complete(f, r))).toEqual(bytes);
      expect(f.chunks[4].epoch).not.toBe(old);
      expect(f.presence.dropped['stale-epoch']).toBe(0); expect(f.presence.dropped.replay).toBe(0);
    } finally { f.dispose(); }
  });

  it('flushes a stationary guest final ack within 67 ms, with a minimum 67 ms send interval', async () => {
    const f = await modelStreamRelay(data(1)), r = f.start();
    try {
      await streamIdle(); await f.step(0); expect(r.progress).toEqual([100]);
      await f.step(66); expect(f.peers).toHaveLength(1); expect(r.settled).not.toHaveBeenCalled();
      await f.step(1); await r.result;
      expect(f.peers.map(p => p.at)).toEqual([0, 67]); expect(f.peers[1].inner.model!.have).toBe(0);
    } finally { f.dispose(); }
  });

  it('recovers a displaced ack using the full have state on a duplicate, without pose changes', async () => {
    const bytes = data(8), f = await modelStreamRelay(bytes), r = f.start();
    try {
      f.dropAcks(); await streamIdle(); await f.step(0); await f.step(67);
      expect(f.chunks).toHaveLength(4); expect(f.peers.at(-1)!.inner.model!.have).toBe(3);
      f.dropAcks(false); await f.step(5000);
      expect(f.peers.filter(p => p.inner.model?.have === 3)).toHaveLength(2);
      expect(new Uint8Array(await complete(f, r))).toEqual(bytes);
    } finally { f.dispose(); }
  });

  it('ignores duplicates and gaps; a retry of the missing index advances exactly once', async () => {
    const bytes = data(4), f = await modelStreamRelay(bytes), r = f.start();
    let packets = 0;
    f.setRoute(frame => ++packets === 2 ? null : frame);
    try {
      await streamIdle(); await f.step(0);
      expect(r.progress).toHaveLength(1); await f.step(67);
      expect(f.peers.at(-1)!.inner.model!.have).toBe(0);
      // Re-deliver 0 (duplicate), then 1..3. Missing chunks were never retained in a second buffer.
      f.all[0].message(f.chunks[0]);
      for (const frame of f.chunks.slice(1, 4)) f.all[0].message(frame);
      await streamIdle(); expect(r.progress).toHaveLength(4); expect(r.allocated).toHaveLength(1);
      await f.step(67);
      expect(new Uint8Array(await complete(f, r))).toEqual(bytes);
      expect(r.progress).toHaveLength(4);
    } finally { f.dispose(); }
  });

  it('rejects a hash mismatch, zeroes the partial allocation and yields no model bytes', async () => {
    const f = await modelStreamRelay(data(1), 'a'.repeat(64)), r = f.start();
    try {
      await streamIdle(); await f.step(0); await f.step(67);
      await expect(r.result).rejects.toThrow('Model check failed');
      expect(r.allocated).toHaveLength(1); expect(r.allocated[0].every(b => b === 0)).toBe(true);
      expect(f.sockets.size).toBe(0); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it.each(['type', 'seq', 'target', 'index'] as const)('rejects authenticated routing/ciphertext manipulation: %s', async field => {
    const f = await modelStreamRelay(data(1)), r = f.start();
    f.setRoute(frame => {
      if (field === 'type') return { ...frame, type: 'sim_state' };
      if (field === 'seq') return { ...frame, seq: frame.seq + 1 };
      if (field === 'target') return { ...frame, target: 'other' };
      const ct = b64uDecode(frame.ct); ct[40] ^= 1; return { ...frame, ct: b64uEncode(ct) };
    });
    try {
      await streamIdle(); await f.step(0);
      await expect(r.result).rejects.toThrow('Model check failed');
      expect(r.allocated).toHaveLength(0); expect(f.sockets.size).toBe(0); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it.each(['oversize', 'total', 'revision'] as const)('checks authenticated %s before allocation', async invalid => {
    const f = await modelStreamRelay(data(1)), r = f.start(); f.setRoute(() => null);
    try {
      await streamIdle(); await f.step(0);
      const head = { type: 'model_chunk', cls: 'reliable', epoch: 'AAAAAAAAAAAAAAAAAAAAAA', epochNo: 0, seq: 100, target: 'observer-1' } as const;
      const base: Record<string, unknown> = { v: 2, type: 'model_chunk', simTime: 0, rev: f.rev, index: 0, total: 1, byteLength: 1, bytes: 'AQ==' };
      const chunk = { ...base,
        ...(invalid === 'oversize' ? { byteLength: L.maxPlainBytes + 1, total: Math.ceil((L.maxPlainBytes + 1) / L.chunkBytes) }
          : invalid === 'total' ? { total: 2 } : { rev: 'b'.repeat(64) }) };
      // Deliberately bypass the sender's strict schema to test the receiving trust boundary.
      const iv = new Uint8Array(12), aad = new TextEncoder().encode(`rv-mu-v2|model_chunk|reliable||${head.epoch}|0|100|observer-1`);
      const ct = await aesGcmEncrypt(f.key, iv, aad, new TextEncoder().encode(JSON.stringify(chunk)), { backend: 'js' });
      f.all[0].message({ ...head, iv: b64uEncode(iv), ct: b64uEncode(ct) }); await streamIdle();
      await expect(r.result).rejects.toThrow('Model check failed');
      expect(r.allocated).toHaveLength(0); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it('bounds inconsistent metadata even when every individual chunk has a valid authenticated schema', async () => {
    const f = await modelStreamRelay(data(6)), r = f.start(); f.setRoute(() => null);
    try {
      await streamIdle(); await f.step(0);
      f.all[0].message(f.chunks[0]); await streamIdle();
      const chunk: ModelChunk = { v: 2, type: 'model_chunk', simTime: 0, rev: f.rev, index: 1,
        byteLength: 2 * L.chunkBytes, total: 2, bytes: encodeModelBytes(new Uint8Array(L.chunkBytes)) };
      f.all[0].message(await injected(f, chunk)); await streamIdle();
      await expect(r.result).rejects.toThrow('Model check failed');
      expect(r.allocated).toHaveLength(1); expect(r.allocated[0].every(b => !b)).toBe(true);
      expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it.each(['stall', 'abort', 'superseded', 'leader-leave', 'leader-error', 'relay-error', 'room-full', 'socket-error', 'socket-close'] as const)(
    'cleans up socket, timers and allocated bytes on %s', async exit => {
      const f = await modelStreamRelay(data(8)), controller = new AbortController(); let current = true;
      const r = f.start({ signal: controller.signal, isCurrent: () => current });
      try {
        await streamIdle(); await f.step(0); expect(r.allocated).toHaveLength(1);
        if (exit === 'stall') { f.setRoute(() => null); await f.step(L.stallMs); }
        else if (exit === 'abort') controller.abort();
        else if (exit === 'superseded') { current = false; await f.step(100); }
        else if (exit === 'leader-leave') f.all[0].message({ type: 'room_leave', id: 'host' });
        else if (exit === 'leader-error') f.all[0].message({ type: 'host_state', state: 'gone' });
        else if (exit === 'relay-error') f.all[0].message({ type: 'error', code: 'relay_failed' });
        else if (exit === 'room-full') f.all[0].message({ type: 'error', code: 'room_full' });
        else if (exit === 'socket-error') f.all[0].onerror?.({});
        else f.all[0].serverClose(1006);
        await streamIdle(); await expect(r.result).rejects.toThrow(exit === 'room-full' ? 'Session is full'
          : exit.startsWith('leader') ? 'Leader disconnected' : exit === 'abort' || exit === 'superseded' ? /cancelled/ : 'Connection too slow');
        expect(r.allocated[0].every(b => !b)).toBe(true); expect(f.all[0].close).toHaveBeenCalled();
        expect(f.all[0].onmessage).toBeNull();
        f.dispose(); expect(f.clock.pending()).toBe(0);
      } finally { f.dispose(); }
    });

  it('starts a new relay id at -1/0 after a disconnect', async () => {
    const f = await modelStreamRelay(data(8)), first = f.start();
    try {
      await streamIdle(); await f.step(0); f.all[0].serverClose(1006); await streamIdle();
      await expect(first.result).rejects.toThrow();
      // The relay removes the disconnected identity before a new membership is created.
      f.sockets.delete('observer-1'); f.leader.leave('observer-1');
      const second = f.start(); await streamIdle(); await f.step(0);
      expect(f.peers.find(p => p.id === 'observer-2')!.inner.model!.have).toBe(-1);
      const frame = f.chunks.find(e => e.target === 'observer-2')!;
      expect(await openModelMessage(f.key, f.rev, frame, { backend: 'js' })).toMatchObject({ index: 0 });
      await complete(f, second);
    } finally { f.dispose(); }
  });

  it('rejects a full room at observer join before requesting or allocating anything', async () => {
    const f = await modelStreamRelay(data(1)); f.rejectObserverJoin(); const r = f.start();
    try {
      await streamIdle(); await expect(r.result).rejects.toThrow('Session is full');
      expect(r.allocated).toHaveLength(0); expect(f.peers).toHaveLength(0); expect(f.chunks).toHaveLength(0);
      expect(f.sockets.size).toBe(0); expect(f.clock.pending()).toBe(0); expect(f.all[0].onclose).toBeNull();
    } finally { f.dispose(); }
  });

  it('cancels on page navigation and unregisters its pagehide listener', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    const f = await modelStreamRelay(data(8)), r = f.start();
    try {
      await streamIdle(); await f.step(0); page.dispatchEvent(new Event('pagehide'));
      await streamIdle(); await expect(r.result).rejects.toThrow(/cancelled/);
      expect(r.allocated[0].every(b => b === 0)).toBe(true); expect(f.clock.pending()).toBe(0);
      page.dispatchEvent(new Event('pagehide')); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); vi.unstubAllGlobals(); }
  });

  it.each(['constructor', 'key', 'pre-aborted'] as const)('cleans up an early %s failure', async stage => {
    const f = await modelStreamRelay(data(1)), controller = new AbortController(); controller.abort();
    const r = f.start(stage === 'constructor' ? { WebSocketImpl: class { constructor() { throw new Error('Cannot open socket'); } } as never }
      : stage === 'key' ? { secret: new Uint8Array(31) } : { signal: controller.signal });
    try {
      await streamIdle(); await expect(r.result).rejects.toThrow();
      expect(r.allocated).toHaveLength(0); expect(f.all).toHaveLength(0); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it('transfers to two guests concurrently and to a later guest, each from zero', async () => {
    const bytes = data(8), f = await modelStreamRelay(bytes), a = f.start(), b = f.start();
    try {
      await streamIdle(); await f.step(0); expect(f.leader.active).toBe(2);
      expect(f.chunks.filter(c => c.target === 'observer-1')).toHaveLength(4);
      expect(f.chunks.filter(c => c.target === 'observer-2')).toHaveLength(4);
      expect(new Uint8Array(await complete(f, a))).toEqual(bytes); expect(new Uint8Array(await complete(f, b))).toEqual(bytes);
      const late = f.start(); await streamIdle(); await f.step(0);
      expect(f.peers.find(p => p.id === 'observer-3')!.inner.model!.have).toBe(-1);
      expect(new Uint8Array(await complete(f, late))).toEqual(bytes);
      expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  }, 30_000); // Three 1 MiB transfers through the pure-JS AES-GCM backend take ~7 s on the test host.

  it('bounds a slow observer window while the real publisher continues simulation snapshots and deltas', async () => {
    const bytes = data(12), f = await modelStreamRelay(bytes), r = f.start();
    const queue: Array<{ frame: MuEnvelope; bytes: number }> = [];
    let buffered = 0, peakBytes = 0, peakQueue = 0;
    f.setRoute(frame => {
      const size = new TextEncoder().encode(JSON.stringify(frame)).length;
      queue.push({ frame, bytes: size }); buffered += size;
      peakBytes = Math.max(peakBytes, buffered); peakQueue = Math.max(peakQueue, queue.length);
      return null;
    });
    try {
      await streamIdle(); await f.step(0);
      for (let tick = 0; tick < 100 && !r.settled.mock.calls.length; tick++) {
        f.host.writer.set('Run', tick % 2 === 0); f.host.tick(); f.host.send();
        if (tick % 5 === 0) f.publisher.snapshot('follower-load'); // Concurrent targeted state traffic.
        await f.publisher.settled();
        const next = queue.shift();
        if (next) { buffered -= next.bytes; f.all[0].message(next.frame); }
        await f.step(100); // One chunk / 100 ms, about 10 Mbit/s, concurrent state traffic.
      }
      expect(new Uint8Array(await r.result)).toEqual(bytes);
      expect(peakQueue).toBeLessThanOrEqual(L.window); expect(peakBytes).toBeLessThan(1024 * 1024);
      expect(buffered).toBe(0); expect(f.host.errors).toEqual([]); expect(f.clock.now()).toBeLessThan(L.stallMs);
      // Deterministic fake-relay throughput; actual relay bandwidth/blocked-send acceptance is remote.
      expect(bytes.length / (f.clock.now() / 1000)).toBeGreaterThan(500_000);
    } finally { f.dispose(); }
  });

  it.each([false, true])('zeroes the receiver-owned derived key after success/failure (hash failure=%s)', async badHash => {
    const f = await modelStreamRelay(data(1), badHash ? 'a'.repeat(64) : undefined), keys: Uint8Array[] = [];
    const original = muCrypto.deriveModelKey;
    vi.spyOn(muCrypto, 'deriveModelKey').mockImplementation(async (...args) => {
      const key = await original(...args); keys.push(key); return key;
    });
    const r = f.start();
    try {
      await streamIdle(); await f.step(0); await f.step(67);
      if (badHash) await expect(r.result).rejects.toThrow('Model check failed'); else await r.result;
      expect(keys).toHaveLength(1); expect(keys[0].every(b => b === 0)).toBe(true);
      expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it('reports a relay blocked-send close after 5 s while the other guest and leader simulation survive', async () => {
    const bytes = data(8), f = await modelStreamRelay(bytes), slow = f.start(), fast = f.start();
    f.setRoute(frame => frame.target === 'observer-1' ? null : frame);
    try {
      await streamIdle(); await f.step(0);
      for (let tick = 0; tick < 10; tick++) { f.host.tick(); f.host.send(); await f.step(67); }
      expect(new Uint8Array(await fast.result)).toEqual(bytes); expect(slow.settled).not.toHaveBeenCalled();
      await f.step(5001 - f.clock.now());
      f.all[0].serverClose(1006, 'Blocked send'); await streamIdle();
      await expect(slow.result).rejects.toThrow('Connection too slow');
      expect(slow.allocated).toHaveLength(0); expect(f.publisher.currentEpoch).toBeTruthy();
      expect(f.host.errors).toEqual([]); expect(fast.progress.at(-1)).toBe(100);
    } finally { f.dispose(); }
  });

  it('uses the existing advertised heartbeat for a long transfer, and clears it on abort', async () => {
    const f = await modelStreamRelay(data(8)), controller = new AbortController(); let count = 0;
    f.setRoute(frame => ++count === 1 ? frame : null);
    const r = f.start({ signal: controller.signal });
    try {
      await streamIdle(); await f.step(0);
      f.all[0].message({ type: 'room_state', selfId: 'observer-1', features: ['heartbeat'], players: [{ id: 'host', role: 'host' }] });
      await streamIdle(); await f.step(29_999);
      expect(f.all[0].sentTypes()).not.toContain('heartbeat');
      f.all[0].message(f.chunks[1]); await streamIdle(); await f.step(1);
      expect(f.all[0].sentTypes().filter(type => type === 'heartbeat')).toHaveLength(1);
      controller.abort(); await streamIdle(); await expect(r.result).rejects.toThrow(/cancelled/);
      expect(f.clock.pending()).toBe(0); expect(r.allocated[0].every(b => b === 0)).toBe(true);
    } finally { f.dispose(); }
  });

  it.each([2500, null])('waits for the actual socket close, bounded at 3 seconds (delay %s)', async delay => {
    const f = await modelStreamRelay(data(1)); f.delayClose(delay); const r = f.start();
    try {
      await streamIdle(); await f.step(0); await f.step(67);
      expect(r.settled).not.toHaveBeenCalled(); expect(f.all[0].close).toHaveBeenCalled();
      await f.step((delay ?? 3000) - 1); expect(r.settled).not.toHaveBeenCalled();
      await f.step(1); await r.result; expect(r.settled).toHaveBeenCalled();
      expect(f.all[0].onclose).toBeNull();
    } finally { f.dispose(); }
  });

  it('discards verified bytes if a new boot cancels while waiting for the real socket close', async () => {
    const f = await modelStreamRelay(data(1)), controller = new AbortController(); f.delayClose(500);
    const r = f.start({ signal: controller.signal });
    try {
      await streamIdle(); await f.step(0); await f.step(67); expect(r.settled).not.toHaveBeenCalled();
      controller.abort(); await f.step(500);
      await expect(r.result).rejects.toThrow(/cancelled/);
      expect(r.allocated[0].every(b => b === 0)).toBe(true); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });
});
