// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// plan-2383 Phase 2 - 9.1c (ordering: serial encryption + seq-ordered receive). The applier part of the
// plan's "burst before snapshot in the same frame" case is delivered with the applier in Phase 3; here the
// invariants it depends on are pinned: send order survives async encryption on both backends, and a receiver
// that sorts by seq reaches the end state defined by seq.
import { describe, expect, it } from 'vitest';
import { b64uEncode, generateSessionKey, openMessage, SerialSealer } from '../src/core/multiuser/rv-mu-crypto';
import { MuAcceptor, type MuAcceptHead } from '../src/core/multiuser/rv-mu-accept';
import type { MuEnvelope, MuInner } from '../src/core/multiuser/rv-mu-protocol';

const EPOCH = b64uEncode(new Uint8Array(16));
const run = { running: true, paused: false, speed: 1, resetCount: 0 };
const doc = { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r', url: 'u' } as const;
const delta = (value: boolean): MuInner => ({ v: 2, simTime: 0, type: 'signal_delta', signals: [{ name: 'S', value }] });
const snapshot = (value: boolean): MuInner => ({
  v: 2, simTime: 0, type: 'state_snapshot', kf: 1, doc, run,
  signals: [{ name: 'S', value }], drives: [], mus: [], preplaced: [],
});

describe('mu ordering', () => {
  for (const backend of ['webcrypto', 'js'] as const) {
    it(`serial sealer: a burst is delivered in submission order (${backend})`, async () => {
      const key = generateSessionKey();
      const sealer = new SerialSealer(key, { backend });
      const sent: Promise<MuEnvelope>[] = [];
      for (let seq = 1; seq <= 20; seq++) {
        sent.push(sealer.seal({ type: 'signal_delta', cls: 'reliable', epoch: EPOCH, epochNo: 1, seq }, delta(seq % 2 === 0)));
      }
      const envs = await Promise.all(sent);
      expect(envs.map(e => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      const opened = await openMessage(key, envs[19], { backend });
      expect(opened.type).toBe('signal_delta');
    });
  }

  it('receive in seq order: delta(false) before snapshot(true) leaves the snapshot state', () => {
    // Arrival order may differ from seq; the receiver processes strictly by seq and the snapshot
    // (seq 3) invalidates everything buffered below it.
    const acceptor = new MuAcceptor('me');
    const arrived: Array<MuAcceptHead & { value: boolean }> = [
      { type: 'signal_delta', epoch: EPOCH, epochNo: 1, seq: 2, value: false },
      { type: 'state_snapshot', epoch: EPOCH, epochNo: 1, seq: 3, value: true },
    ];
    let state: boolean | undefined;
    let snapshotSeq = -1;
    const ordered = [...arrived].sort((a, b) => a.seq - b.seq);
    // The first message of an epoch must be a snapshot, so a lone early delta is parked, not applied.
    const parked = ordered.filter(m => m.type !== 'state_snapshot');
    for (const m of ordered.filter(m => m.type === 'state_snapshot')) {
      expect(acceptor.accept(m).ok).toBe(true);
      state = m.value;
      snapshotSeq = acceptor.lastSnapshotSeq;
    }
    for (const m of parked) if (m.seq > snapshotSeq) state = m.value; // seq 2 < 3 -> invalid, not applied
    expect(state).toBe(true);
  });

  it('reliable event after the snapshot applies; one before it does not', () => {
    const acceptor = new MuAcceptor('me');
    expect(acceptor.accept({ type: 'state_snapshot', epoch: EPOCH, epochNo: 1, seq: 10 }).ok).toBe(true);
    expect(acceptor.accept({ type: 'mu_lifecycle', epoch: EPOCH, epochNo: 1, seq: 9 })).toMatchObject({ ok: false });
    expect(acceptor.accept({ type: 'mu_lifecycle', epoch: EPOCH, epochNo: 1, seq: 11 })).toMatchObject({ ok: true });
  });
});
