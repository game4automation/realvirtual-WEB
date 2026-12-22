// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { b64uEncode, deriveModelKey, openMessage, openModelMessage, sealMessage, type MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import { MuModelStreamLeader } from '../src/core/multiuser/rv-mu-model-stream-leader';
import { MuPresenceLeader } from '../src/core/multiuser/rv-mu-presence-leader';
import { MU_MODEL_LIMITS as L, type MuEnvelope, type PeerState } from '../src/core/multiuser/rv-mu-protocol';
import { muLeaderFixture } from './helpers/mu-leader-fixture';
import { muFakeClock } from './helpers/mu-fake-clock';

const REV = 'a'.repeat(64), SECRET = new Uint8Array(32).fill(17), SESSION = new Uint8Array(32).fill(9);
const BOOT_EPOCH = b64uEncode(new Uint8Array(16));
const POSE = { pos: [1, 2, 3], dir: [0, 0, 1] } as const;

async function fixture() {
  const f = muLeaderFixture(), clock = muFakeClock();
  let presence: MuPresenceLeader | undefined;
  const publisher = f.start({ plaintext: false, sessionKey: SESSION, onEpoch: () => presence?.onEpoch() });
  const stream = new MuModelStreamLeader({ now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    send: (chunk, target, key, valid) => publisher.emitModelChunk(chunk, target, key, valid) });
  await stream.provide(new Uint8Array(8 * L.chunkBytes - 3), REV, SECRET);
  presence = new MuPresenceLeader({ key: SESSION, hostColor: '#1e88ff', resolves: () => true,
    currentEpoch: () => publisher.currentEpoch, emit: (inner, target) => publisher.emitPresence(inner, target), model: stream });
  presence.setRoster('host', [{ id: 'host', role: 'host', name: 'Host' },
    { id: 'observer', role: 'observer', name: 'Loader', color: '#e53935' }, { id: 'follower', role: 'follower', name: 'Guest', color: '#e53935' }]);
  const key = await deriveModelKey(SECRET, REV);
  await publisher.settled();
  async function peer(seq: number, have = -1, patch: Partial<PeerState> = {}, options: { key?: Uint8Array; from?: string; epoch?: string } = {}) {
    const from = options.from ?? 'observer';
    const inner: PeerState = { v: 2, type: 'peer_state', simTime: 0, selfId: from, model: { rev: REV, have }, ...patch };
    const head: MuSealHead = { type: 'peer_state', cls: 'latest', stream: 'peer', epoch: options.epoch ?? BOOT_EPOCH, epochNo: 0, seq };
    return { ...await sealMessage(options.key ?? key, head, inner), from, fromRole: 'observer' };
  }
  const chunks = () => f.packets.filter(p => p.type === 'model_chunk') as unknown as MuEnvelope[];
  return { f, stream, clock, presence, publisher, peer, key, chunks,
    async idle() { await vi.waitFor(() => expect(presence!.active).toBe(0)); await publisher.settled(); },
    dispose() { presence!.dispose(); stream.dispose(); f.dispose(); } };
}

describe('P4 observer trust boundary and publisher integration', () => {
  it('accepts a model-only observer without a snapshot/epoch and uses targeted host-sequenced chunks', async () => {
    const f = await fixture();
    try {
      f.presence.ingest(await f.peer(1));
      await vi.waitFor(() => expect(f.chunks()).toHaveLength(4));
      expect(f.presence.colorOf('observer')).toBeUndefined();
      expect([...f.presence.participants.keys()]).toEqual(['host', 'follower']);
      expect(f.presence.colorOf('follower')).toBe('#e53935'); // observer never claims its colour wish
      const rosterEnvelope = f.f.packets.find(p => p.type === 'presence_roster') as unknown as MuEnvelope;
      const roster = await openMessage(SESSION, rosterEnvelope);
      expect(roster.type).toBe('presence_roster');
      if (roster.type === 'presence_roster') expect(roster.members.map(m => m.id)).toEqual(['host', 'follower']);
      for (const [index, envelope] of f.chunks().entries()) {
        expect(envelope.target).toBe('observer');
        expect(await openModelMessage(f.key, REV, envelope)).toMatchObject({ type: 'model_chunk', index });
      }
      f.presence.initTarget('observer'); await f.publisher.settled();
      expect(f.f.packets.some(p => p.target === 'observer' && p.type !== 'model_chunk')).toBe(false);
      const seq = f.f.packets.map(p => p.seq);
      expect(seq.every((s, i) => i === 0 || s > seq[i - 1])).toBe(true);
    } finally { f.dispose(); }
  });

  it('observers do not consume visible presence slots, including when they join before followers', async () => {
    const f = await fixture();
    try {
      f.presence.setRoster('host', [
        { id: 'host', role: 'host' },
        ...Array.from({ length: 20 }, (_, i) => ({ id: `o${i}`, role: 'observer' })),
        ...Array.from({ length: 16 }, (_, i) => ({ id: `g${i}`, role: 'follower' })),
      ]);
      expect(f.presence.participants.size).toBe(16);
      expect([...f.presence.participants.keys()].some(id => id.startsWith('o'))).toBe(false);
      f.presence.leave('g0');
      f.presence.setRoster('host', [{ id: 'host', role: 'host' },
        ...Array.from({ length: 15 }, (_, i) => ({ id: `g${i + 1}`, role: 'follower' }))]);
      expect(f.presence.participants.has('g15')).toBe(true);
    } finally { f.dispose(); }
  });

  it('rejects observer pose/selection, an epoch-key request, forged identities and replays without poisoning seq', async () => {
    const f = await fixture();
    try {
      for (const patch of [{ pose: { pos: [...POSE.pos], dir: [...POSE.dir] }, selection: [] }, { selfId: 'host' }] as Partial<PeerState>[]) {
        f.presence.ingest(await f.peer(100, -1, patch)); await f.idle();
      }
      f.presence.ingest(await f.peer(100, -1, {}, { key: SESSION })); await f.idle();
      expect(f.chunks()).toHaveLength(0);
      expect(f.presence.dropped.role).toBe(1); expect(f.presence.dropped['self-mismatch']).toBe(1);
      expect(f.presence.dropped['auth-failed']).toBe(1);
      f.presence.ingest(await f.peer(1)); await vi.waitFor(() => expect(f.chunks()).toHaveLength(4));
      f.presence.ingest(await f.peer(1)); await f.idle(); expect(f.presence.dropped.replay).toBe(1);
      f.presence.ingest(await f.peer(2, 3)); await vi.waitFor(() => expect(f.chunks()).toHaveLength(8));
      expect(f.presence.participants.has('observer')).toBe(false);
    } finally { f.dispose(); }
  });

  it('keeps observer authentication, ack seq and the transfer alive through a leader epoch reset', async () => {
    const f = await fixture();
    try {
      const bootRequest = await f.peer(1);
      f.presence.ingest(bootRequest); await vi.waitFor(() => expect(f.chunks()).toHaveLength(4));
      const oldEpoch = f.chunks()[0].epoch;
      f.publisher.reset(); await f.publisher.settled(); expect(f.publisher.currentEpoch).not.toBe(oldEpoch);
      f.presence.ingest(bootRequest); await f.idle(); expect(f.presence.dropped.replay).toBe(1);
      // The observer keeps the synthetic bootstrap epoch, model key and increasing sender seq.
      f.presence.ingest(await f.peer(2, 3)); await vi.waitFor(() => expect(f.chunks()).toHaveLength(8));
      expect(f.chunks()[4].epoch).toBe(f.publisher.currentEpoch);
      expect(await openModelMessage(f.key, REV, f.chunks()[4])).toMatchObject({ index: 4 });
      f.presence.ingest(await f.peer(3, 7)); await f.idle();
      expect(f.stream.progress[0]).toMatchObject({ state: 'complete', percent: 100 });
      expect(f.presence.dropped['stale-epoch']).toBe(0);
    } finally { f.dispose(); }
  });

  it('a follower still uses its epoch key and may include a model request in full presence', async () => {
    const f = await fixture();
    try {
      f.presence.ingest(await f.peer(1, -1, { pose: { pos: [...POSE.pos], dir: [...POSE.dir] }, selection: ['#part'] },
        { key: SESSION, from: 'follower', epoch: f.publisher.currentEpoch }));
      await vi.waitFor(() => expect(f.chunks()).toHaveLength(4));
      expect(f.chunks().every(e => e.target === 'follower')).toBe(true);
      expect(f.presence.participants.get('follower')?.selection).toEqual(['#part']);
    } finally { f.dispose(); }
  });

  it('an observer decryption already in flight is not discarded by an epoch reset', async () => {
    const f = await fixture(); let release!: () => void;
    const original = f.stream.openPeer.bind(f.stream);
    vi.spyOn(f.stream, 'openPeer').mockImplementation(async env => {
      await new Promise<void>(r => { release = r; }); return original(env);
    });
    try {
      f.presence.ingest(await f.peer(1)); f.publisher.reset(); await f.publisher.settled(); release();
      await vi.waitFor(() => expect(f.chunks()).toHaveLength(4)); expect(f.presence.dropped.stale).toBe(0);
    } finally { f.dispose(); }
  });

  it('bounds a model request flood before decryption with latest-wins slots and two decryptions', async () => {
    const f = await fixture();
    const original = f.stream.openPeer.bind(f.stream), release: Array<() => void> = [];
    vi.spyOn(f.stream, 'openPeer').mockImplementation(async env => {
      await new Promise<void>(r => release.push(r)); return original(env);
    });
    try {
      const request = await f.peer(1);
      for (let i = 0; i < 3000; i++) f.presence.ingest(request);
      expect(f.presence.active).toBe(2); expect(f.presence.peakActive).toBe(2);
      expect(f.presence.dropped.replaced).toBe(2997);
      release.splice(0).forEach(r => r());
      await vi.waitFor(() => expect(release).toHaveLength(1)); release.splice(0).forEach(r => r());
      await f.idle(); await vi.waitFor(() => expect(f.chunks()).toHaveLength(4));
      expect(f.stream.active).toBe(1); expect(f.presence.peakActive).toBe(2);
      expect(f.presence.dropped.replay).toBe(2);
    } finally { release.forEach(r => r()); f.dispose(); }
  });

  it('leave discards an in-flight authenticated request and frees the member transfer', async () => {
    const f = await fixture(); let release!: () => void;
    const original = f.stream.openPeer.bind(f.stream);
    vi.spyOn(f.stream, 'openPeer').mockImplementation(async env => {
      await new Promise<void>(r => { release = r; }); return original(env);
    });
    try {
      f.presence.ingest(await f.peer(1)); f.presence.leave('observer'); release(); await f.idle();
      expect(f.chunks()).toHaveLength(0); expect(f.stream.progress).toEqual([]);
      expect(f.presence.dropped.stale).toBe(1);
      const roster = f.f.packets.filter(p => p.type === 'presence_roster');
      // Encrypted roster contents are tested via the participant snapshot above.
      expect(roster.length).toBeGreaterThan(0);
    } finally { f.dispose(); }
  });
});
