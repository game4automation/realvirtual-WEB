// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { MuModelStreamLeader } from '../src/core/multiuser/rv-mu-model-stream-leader';
import { MU_MODEL_LIMITS as L, type ModelChunk } from '../src/core/multiuser/rv-mu-protocol';
import { muFakeClock } from './helpers/mu-fake-clock';

const REV = 'a'.repeat(64), SECRET = new Uint8Array(32).fill(17);
const drain = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

async function fixture(chunks = 10, ids = ['a']) {
  const clock = muFakeClock(), sent: Array<{ chunk: ModelChunk; target: string }> = [];
  const bytes = new Uint8Array(chunks * L.chunkBytes - 13).fill(3);
  const leader = new MuModelStreamLeader({ now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    send: async (chunk, target, _key, current) => { if (!current()) return false; sent.push({ chunk, target }); return true; } });
  await leader.provide(bytes, REV, SECRET);
  leader.setMembers(ids.map(id => ({ id, role: 'observer' })));
  const ack = async (id: string, have: number) => { leader.acknowledge(id, { rev: REV, have }); await drain(); };
  return { leader, clock, bytes, sent, ack, indices: (id = 'a') => sent.filter(s => s.target === id).map(s => s.chunk.index) };
}

describe('leader model streaming (P4 window, connection and flood bounds)', () => {
  it('sends four 128 KiB chunks, fills only the acknowledged window, and frees a completed slot', async () => {
    const f = await fixture(10);
    try {
      await f.ack('a', -1); expect(f.indices()).toEqual([0, 1, 2, 3]);
      expect(f.sent[0].chunk).toMatchObject({ total: 10, byteLength: f.bytes.length, rev: REV });
      await f.ack('a', 1); expect(f.indices()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(f.leader.progress[0].percent).toBe(20);
      await f.ack('a', 5); await f.ack('a', 9);
      expect(f.indices()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(f.leader.progress[0]).toMatchObject({ state: 'complete', percent: 100 });
      expect(f.leader.active).toBe(0); expect(f.clock.pending()).toBe(0);
      await f.ack('a', -1); expect(f.sent).toHaveLength(10);
    } finally { f.leader.dispose(); }
  });

  it('repeated requests are idempotent and do not postpone the 30 second stall abort', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1);
      for (let second = 0; second < 30; second++) {
        for (let n = 0; n < 100; n++) f.leader.acknowledge('a', { rev: REV, have: -1 });
        f.clock.advance(1000); await drain();
      }
      expect(f.leader.progress[0].state).toBe('aborted'); expect(f.leader.dropped.timeout).toBe(1);
      expect(f.leader.active).toBe(0); expect(f.clock.pending()).toBe(0);
      // Initial window plus at most one duplicate per five seconds; never another full window.
      expect(f.sent.length).toBeLessThanOrEqual(9);
    } finally { f.leader.dispose(); }
  });

  it('resends from the highest accepted contiguous index on the same connection', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1); await f.ack('a', 1);
      f.clock.advance(L.retryMs); await drain(); expect(f.indices().at(-1)).toBe(2);
      // The guest already has index 5; a coalesced/lost ack is recovered by the duplicate.
      await f.ack('a', 5); expect(f.indices().slice(-4)).toEqual([6, 7, 8, 9]);
    } finally { f.leader.dispose(); }
  });

  it('starts the 30 second stall deadline at the last accepted progress, never a later retry tick', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1); f.clock.advance(123); await f.ack('a', 0);
      f.clock.advance(L.stallMs - 1); await drain(); expect(f.leader.progress[0].state).toBe('sending');
      f.clock.advance(1); await drain(); expect(f.leader.progress[0].state).toBe('aborted');
    } finally { f.leader.dispose(); }
  });

  it('re-providing the same revision preserves its transfer; a new revision invalidates old sends and bytes', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1); await f.ack('a', 1);
      const redundant = f.bytes.slice(); await f.leader.provide(redundant, REV, SECRET);
      expect(redundant.every(b => b === 0)).toBe(true);
      await f.ack('a', -1); expect(f.sent).toHaveLength(6); expect(f.leader.progress[0].percent).toBe(20);
      await f.leader.provide(new Uint8Array(1).fill(5), 'b'.repeat(64), SECRET);
      expect(f.bytes.every(b => b === 0)).toBe(true); expect(f.leader.progress).toEqual([]); expect(f.clock.pending()).toBe(0);
      await f.ack('a', 2); expect(f.leader.dropped.revision).toBe(1);
    } finally { f.leader.dispose(); }
  });

  it('a superseded key derivation cannot restore an older model after a newer provision', async () => {
    const f = await fixture();
    try {
      const old = new Uint8Array(10).fill(1), newest = new Uint8Array(11).fill(2);
      const results = await Promise.all([
        f.leader.provide(old, 'b'.repeat(64), SECRET), f.leader.provide(newest, 'c'.repeat(64), SECRET),
      ]);
      expect(results).toEqual([false, true]); expect(f.leader.revision).toBe('c'.repeat(64));
      expect(old.every(b => b === 0)).toBe(true); expect(newest[0]).toBe(2);
    } finally { f.leader.dispose(); }
  });

  it('a failed member send aborts just that transfer and releases a waiting slot', async () => {
    const clock = muFakeClock(), sent: string[] = [];
    const leader = new MuModelStreamLeader({ now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
      send: async (_chunk, target) => { if (target === 'a') throw new Error('send failed'); sent.push(target); return true; } });
    try {
      await leader.provide(new Uint8Array(1), REV, SECRET);
      leader.setMembers(['a', 'b', 'c'].map(id => ({ id, role: 'observer' })));
      for (const id of ['a', 'b', 'c']) leader.acknowledge(id, { rev: REV, have: -1 });
      await drain(); expect(leader.dropped.send).toBe(1); expect(sent).toEqual(['b', 'c']);
      expect(leader.progress.find(t => t.id === 'a')?.state).toBe('aborted'); expect(leader.active).toBe(2);
    } finally { leader.dispose(); expect(clock.pending()).toBe(0); }
  });

  it('rejects backwards, duplicate and beyond-sent acknowledgements without advancing progress', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1); await f.ack('a', 4); expect(f.leader.dropped.acknowledgement).toBe(1);
      await f.ack('a', 1); await f.ack('a', 0); await f.ack('a', 1); await f.ack('a', 99);
      expect(f.leader.dropped.acknowledgement).toBe(4); expect(f.sent).toHaveLength(6);
      f.leader.acknowledge('a', { rev: 'b'.repeat(64), have: 2 });
      expect(f.leader.dropped.revision).toBe(1);
    } finally { f.leader.dispose(); }
  });

  it('a reconnect has a new id and starts at zero; an ack alone never resumes across connections', async () => {
    const f = await fixture();
    try {
      await f.ack('a', -1); await f.ack('a', 2); f.leader.leave('a');
      f.leader.setMembers([{ id: 'b', role: 'observer' }]);
      await f.ack('b', 2); expect(f.indices('b')).toEqual([]);
      await f.ack('b', -1); expect(f.indices('b')).toEqual([0, 1, 2, 3]);
      await f.ack('a', -1); expect(f.leader.progress.map(p => p.id)).toEqual(['b']);
    } finally { f.leader.dispose(); }
  });

  it('allows only two restarts per member/revision after an abort, even under a request flood', async () => {
    const f = await fixture();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        await f.ack('a', -1); expect(f.leader.active).toBe(1);
        f.clock.advance(L.stallMs); await drain(); expect(f.leader.active).toBe(0);
      }
      const count = f.sent.length;
      for (let i = 0; i < 1000; i++) f.leader.acknowledge('a', { rev: REV, have: -1 });
      await drain(); expect(f.sent).toHaveLength(count); expect(f.leader.dropped.restart).toBe(1000);
    } finally { f.leader.dispose(); }
  });

  it.each(['leave', 'timeout', 'success'] as const)('two concurrent transfers, the third waits until %s', async exit => {
    const f = await fixture(4, ['a', 'b', 'c']);
    try {
      await f.ack('a', -1); await f.ack('b', -1); await f.ack('c', -1);
      expect(f.leader.active).toBe(2); expect(f.indices('c')).toEqual([]);
      expect(f.clock.pending()).toBe(2);
      if (exit === 'leave') f.leader.leave('a');
      else if (exit === 'timeout') f.clock.advance(L.stallMs);
      else await f.ack('a', 3);
      await drain(); expect(f.indices('c')).toEqual([0, 1, 2, 3]); expect(f.leader.active).toBeLessThanOrEqual(2);
    } finally { f.leader.dispose(); expect(f.clock.pending()).toBe(0); expect(f.bytes.every(b => b === 0)).toBe(true); }
  });

  it.each(['leave', 'close', 'replacement'] as const)('late sends after %s cannot deliver stale chunks', async exit => {
    const clock = muFakeClock(); let release!: () => void;
    let capturedKey!: Uint8Array; const delivered: ModelChunk[] = [];
    const leader = new MuModelStreamLeader({ now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
      send: async (chunk, _target, key, current) => {
        capturedKey = key; await new Promise<void>(r => { release = r; });
        if (!current()) return false; delivered.push(chunk); return true;
      } });
    try {
      await leader.provide(new Uint8Array(1), REV, SECRET);
      leader.setMembers([{ id: 'a', role: 'observer' }]); leader.acknowledge('a', { rev: REV, have: -1 });
      if (exit === 'leave') leader.leave('a');
      else if (exit === 'close') leader.dispose();
      else await leader.provide(new Uint8Array(1), 'b'.repeat(64), SECRET);
      release(); await drain(); expect(delivered).toEqual([]); expect(clock.pending()).toBe(0);
      if (exit !== 'leave') expect(capturedKey.every(b => b === 0)).toBe(true);
    } finally { leader.dispose(); }
  });

  it('a roster removing several members never starts another departed member while releasing slots', async () => {
    const f = await fixture(4, ['a', 'b', 'c']);
    try {
      await f.ack('a', -1); await f.ack('b', -1); await f.ack('c', -1);
      f.leader.setMembers([]); await drain();
      expect(f.indices('c')).toEqual([]); expect(f.leader.progress).toEqual([]); expect(f.clock.pending()).toBe(0);
    } finally { f.leader.dispose(); }
  });
});
