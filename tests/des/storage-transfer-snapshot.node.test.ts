// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { storageTransferFixture as fixture } from './storage-transfer-fixture';
import { getSignalSlotFields } from '../../src/core/engine/rv-component-registry';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';
import type { StorageMu } from '../../src/core/storage-locations/rv-storage-model';
import { HANDSHAKE_FAULT } from '../../src/core/storage-locations/transfer/storage-transfer-handshake';

// Contracts: signals 1/2/4/6/7; plugins 1/2/4/9; node-identity 1/4/5/10/13;
// tier-boundary 5/7. Reset/restore are distinct (plan R2-3 and R2-4).
type Kind = 'Take' | 'Store' | 'Retrieve' | 'Drop';
type Phase = 'idle' | 'acked' | 'fault' | 'blocked';
type Fixture = ReturnType<typeof fixture>;
type State = { handshake: Record<string, { phase: string; fault: number }>;
  infeed: StorageMu | null; carry: StorageMu | null; outfeed: StorageMu | null };
type Part = { prop: { __storageTransfer: State }; behaviourState: { queued: boolean } };
function transferPart(saved: DESSnapshotV4): Part {
  const part = saved.parts.find(p => (p.state as unknown as Partial<Part>)?.prop?.__storageTransfer);
  if (!part) throw new Error('Missing transfer snapshot part');
  return part.state as unknown as Part;
}
function accept(f: Fixture) {
  const mu = f.runner.createMU(); expect(f.transfer.acceptMU(mu)).toBe(true); f.drain();
  return { id: mu.id, gen: mu.generation };
}
function prepare(f: Fixture, kind: Kind, phase: Phase) {
  if (phase === 'blocked') {
    f.set(`${kind}Request`, true);
    f.runner.reset(); f.drain();
    return;
  }
  if (phase !== 'fault') {
    accept(f);
    if (kind !== 'Take') f.request('Take');
    if (kind === 'Retrieve') f.request('Store', 0);
  }
  if (kind === 'Store' || kind === 'Retrieve') f.set(`${kind}Slot`, 0);
  if (kind === 'Drop') f.sink.setFailure(true);
  f.set(`${kind}Request`, true);
  if (phase !== 'idle') f.drain();
}
const cases = (['Take', 'Store', 'Retrieve', 'Drop'] as const).flatMap(kind =>
  (['idle', 'acked', 'fault', 'blocked'] as const).map(phase => ({ kind, phase })));

describe('StorageTransfer snapshot mid-handshake (2475 step 3.5 / 9.10 a)', () => {
  it.each(cases)('restores $kind in $phase with identical feedback and continuation', ({ kind, phase }) => {
    const f = fixture(0); prepare(f, kind, phase);
    expect(f.state().handshake[kind.toLowerCase()].phase).toBe(phase);
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    const feedback = getSignalSlotFields('StorageTransfer').filter(s => s.direction === 'plcInput');
    const outputs = feedback.map(s => [s.field, f.signalStore.get(s.field)] as const);
    f.drain();
    const continued = f.runner.snapshotJson();
    // Change the live handshake, outputs and event guard before restoring.
    f.set(`${kind}Request`, false); f.drain();
    const attempts: Array<[string, string]> = [];
    f.signalStore.setWriteAttemptObserver((signal, writerId) => attempts.push([signal, writerId]));
    f.runner.restoreFull(saved);
    f.signalStore.setWriteAttemptObserver(null);
    expect(f.runner.fullSnapshot()).toEqual(saved);
    for (const [field, value] of outputs) {
      expect(f.signalStore.get(field)).toEqual(value);
      expect(attempts.filter(([signal, writer]) => signal === field
        && writer === 'component:StorageTransfer:#transfer')).toHaveLength(1);
    }
    f.drain();
    expect(f.runner.snapshotJson()).toBe(continued);
    const occupancy = structuredClone(f.storage.model.state);
    f.reapply.reapplyAll(); f.drain(); f.drain();
    expect(f.storage.model.state).toEqual(occupancy); // Held ack/fault/blocked never books again.
  });

  it.each(['same runner', 'fresh runner'])('restores occupancy, reservations and three occupied transfer positions on %s', target => {
    const f = fixture(0);
    const stored = accept(f); f.request('Take'); f.request('Store', 0);
    f.sink.setFailure(true);
    const outfeed = accept(f); f.request('Take'); f.request('Drop');
    const carry = accept(f); f.request('Take');
    const infeed = accept(f);
    const reservation = f.storage.model.reserve(1, '#dispatcher') as number;
    expect(reservation).toBeGreaterThan(0);
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    const state = f.state(), occupancy = structuredClone(f.storage.model.state);
    const g = target === 'fresh runner' ? fixture(0) : f;
    // The live world diverges; prepare must use the saved occupancy and MU owners.
    if (g === f) {
      expect(f.storage.model.cancel(reservation, '#dispatcher')).toBeNull();
      f.request('Store', 2); f.sink.setFailure(false); f.transfer.onDownstreamReady(f.sink); f.drain();
    }
    g.runner.restoreFull(saved);
    expect(g.state()).toEqual(state); expect(g.storage.model.state).toEqual(occupancy);
    expect(g.state()).toMatchObject({ carry, infeed, outfeed });
    expect(g.storage.model.slotOf(stored)).toBe(0);
    expect(g.get('Stock')).toBe(1); expect(g.get('OutfeedFree')).toBe(false);
    expect(g.transfer.currentLoad).toBe(4);
    for (const ref of [stored, carry, infeed, outfeed]) {
      const mu = g.manager.getMUByRef(ref) as DESMU | null;
      expect(mu).not.toBeNull(); expect(mu!.currentComponent).toBe(g.transfer);
      expect(g.self.mus.some(m => m.id === ref.id && m.generation === ref.gen)).toBe(true);
    }
    expect(g.storage.model.describe(1)).toMatchObject({ reservation, owner: '#dispatcher' });
    // A restored reservation is still consumable by the normal signal handshake.
    g.set('StoreReservation', reservation); g.request('Store', 1);
    expect(g.storage.model.slotOf(carry)).toBe(1);
    expect(g.storage.model.describe(1)).toMatchObject({ reservation: 0, owner: null });
    expect(g.get('Stock')).toBe(2);
  });

  it('restores blocked verbatim, while reset clears ack/fault, blocks high requests and expires reservations', () => {
    const f = fixture(0);
    f.set('RetrieveRequest', true); f.runner.reset(); f.drain();
    const token = f.storage.model.reserve(1, '#dispatcher') as number;
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    f.set('RetrieveRequest', false); f.drain();
    f.runner.restoreFull(saved); f.drain();
    expect(f.state().handshake.retrieve.phase).toBe('blocked');
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.NONE);
    expect(f.storage.model.describe(1)).toMatchObject({ reservation: token });
    f.set('RetrieveRequest', false); f.drain();
    f.set('TakeRequest', true); f.drain(); // fault
    f.set('TakeRequest', false); f.drain();
    accept(f); f.set('TakeRequest', true); f.drain(); // acked
    f.set('StoreRequest', true); f.set('StoreSlot', 999); f.drain(); // fault
    f.runner.reset(); f.drain();
    expect(f.state().handshake.take).toEqual({ phase: 'blocked', fault: 0 });
    expect(f.state().handshake.store).toEqual({ phase: 'blocked', fault: 0 });
    expect(f.state().handshake.retrieve).toEqual({ phase: 'idle', fault: 0 });
    expect(f.get('Fault')).toBe(0); expect(f.get('TakeAck')).toBe(false);
    expect(f.storage.model.stock()).toBe(0);
    expect(f.storage.model.cancel(token, '#dispatcher')).toBe('UnknownReservation');
    expect(f.storage.model.reserve(1, '#dispatcher')).not.toBe(token);
    f.set('TakeRequest', false); f.set('StoreRequest', false); f.drain();
    accept(f); f.request('Take'); f.set('StoreReservation', token);
    f.set('StoreSlot', 1); f.set('StoreRequest', true); f.drain();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_RESERVED);
    expect(f.storage.model.stock()).toBe(0);
  });

  it.each([
    ['unknown MU', (s: Part) => { s.prop.__storageTransfer.carry = { id: 999999, gen: 0 }; }, /unknown.*carry MU/i],
    ['stale generation', (s: Part) => { s.prop.__storageTransfer.carry!.gen++; }, /unknown.*carry MU/i],
    ['unowned MU', (s: Part) => { s.prop.__storageTransfer.carry = s.prop.__storageTransfer.infeed; }, /unowned.*carry MU/i],
    ['bad phase', (s: Part) => { s.prop.__storageTransfer.handshake.take.phase = 'running'; }, /invalid take phase/i],
    ['bad fault', (s: Part) => { s.prop.__storageTransfer.handshake.take.fault = 999; }, /invalid take fault/i],
    ['bad queued flag', (s: Part) => { delete (s.behaviourState as Partial<Part['behaviourState']>).queued; }, /invalid queued flag/i],
  ] as const)('refuses %s before mutating the world', (name, corrupt, reason) => {
    const f = fixture(0); accept(f); f.request('Take');
    const foreign = f.runner.createMU(); expect(f.source.acceptMU(foreign)).toBe(true);
    const saved = JSON.parse(f.runner.snapshotJson()) as DESSnapshotV4;
    const invalid = structuredClone(saved), part = transferPart(invalid);
    if (name === 'unowned MU') part.prop.__storageTransfer.infeed = { id: foreign.id, gen: foreign.generation };
    corrupt(part);
    if (name === 'unowned MU') part.prop.__storageTransfer.infeed = null;
    expect(() => f.runner.restoreFull(invalid)).toThrow(reason);
    expect(f.runner.fullSnapshot()).toEqual(saved);
  });
});

it('run preparation resets filled storage before binding and snapshot RESTORE wins afterwards (H1/M4)', () => {
  const f = fixture(2); const a = f.storeNext(0); f.storeNext(1);
  const token = f.storage.model.reserve(0, '#dispatcher') as number;
  expect(token).toBeGreaterThan(0);
  const saved = f.runner.fullSnapshot(), occupancy = structuredClone(f.storage.model.state);
  const reset = vi.spyOn(f.storage, 'reset');
  f.runner.reset(); f.drain();
  expect(reset).toHaveBeenCalledTimes(1);
  expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
  expect(f.storage.model.cancel(token, '#dispatcher')).toBe('UnknownReservation');
  f.runner.restoreFull(saved);
  expect(reset).toHaveBeenCalledTimes(1); // Restore never starts another empty lifetime.
  expect(f.storage.model.state).toEqual(occupancy); expect(f.get('Stock')).toBe(2);
  f.set('RetrieveReservation', 0); f.set('RetrieveRequest', true); f.drain();
  expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_RESERVED);
  expect(f.storage.model.stock()).toBe(2);
  f.set('RetrieveRequest', false); f.drain();
  f.set('RetrieveReservation', token); f.request('Retrieve', 0);
  expect(f.get('CarryMu')).toBe(a.id); expect(f.storage.model.stock()).toBe(1);
  expect(f.storage.model.cancel(token, '#dispatcher')).toBe('UnknownReservation');
  reset.mockRestore();
});
