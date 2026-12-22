// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { RVStorageModel, type StorageState } from '../../src/core/storage-locations/rv-storage-model';
import { storageSnapshotParticipant } from '../../src/core/storage-locations/rv-storage-snapshot';
import type { SnapshotJson } from '../../src/core/sdk/rv-snapshot-contract-types';

const create = () => new RVStorageModel({ groups: [0, 0, 0, 0] }, [3, 2, 1, 0], undefined, () => 0);
describe('StorageLocations snapshot (9.4 c)', () => {
  it('restores exact JSON and all derived indexes, preserving reservations until reset', () => {
    const model = create();
    model.reset(); // Exercise nonzero reservation epochs too.
    model.occupy(0, { id: 7, gen: 2 }, 0, 'pallet');
    model.occupy(1, { id: 8, gen: 3 }, 0, 'pallet');
    const token = model.reserve(2, 'crane') as number;
    const participant = storageSnapshotParticipant('placement#rack', () => model);
    expect(participant.key).toBe('placement#rack');
    const captured = participant.capture() as SnapshotJson;
    const bytes = JSON.stringify(captured);
    model.vacate(0); model.cancel(token, 'crane');
    model.occupy(2, { id: 9, gen: 0 }, 0, 'other'); model.reserve(3, 'other');
    expect(JSON.stringify(captured)).toBe(bytes);
    expect(participant.validate(captured)).toEqual([]);
    const prepared = participant.prepare(captured);
    expect(model.stockByKey('other')).toBe(1); // Preparation does not mutate live state.
    participant.commit(prepared);
    expect(JSON.stringify(participant.capture())).toBe(bytes);
    expect(model.keys()).toEqual([['pallet', 2]]);
    expect(model.stockByKey('other')).toBe(0);
    expect(model.locateByKey(0, 'pallet', 'Fifo')).toBe(0);
    expect(model.locateByKey(0, 'pallet', 'Random')).toBe(0);
    expect(model.slotOf({ id: 7, gen: 2 })).toBe(0);
    expect(model.findFree(0, 'NearestFree')).toBe(3);
    expect(model.cancel(token, 'wrong')).toBe('ReservationOwnerMismatch');
    expect(model.cancel(token, 'crane')).toBeNull();
    participant.commit(participant.prepare(captured));
    model.vacate(0);
    expect(model.locateByKey(0, 'pallet', 'Fifo')).toBe(1);
    participant.commit(participant.prepare(captured));
    model.reset();
    expect(model.state.reservationEpoch).toBe(2);
    expect(model.cancel(token, 'crane')).toBe('UnknownReservation');
    expect(model.reserve(2, 'crane')).not.toBe(token);
    expect(model.keys()).toEqual([]);
  });

  it('refuses a different place count with a clear reason and no mutation', () => {
    const model = create();
    const p = storageSnapshotParticipant('#rack', () => model);
    const wrong = new RVStorageModel({ groups: [0] }, [0]).state as unknown as SnapshotJson;
    const before = JSON.stringify(model.state);
    expect(p.validate(wrong).join()).toContain('place count mismatch');
    expect(() => p.prepare(wrong)).toThrow('place count mismatch');
    expect(JSON.stringify(model.state)).toBe(before);
  });

  it('follows the live model when the component replaces it on reset', () => {
    let model = create();
    const p = storageSnapshotParticipant('second-placement#rack', () => model);
    model.reserve(1, 'owner');
    const saved = p.capture() as SnapshotJson;
    model = create();
    p.commit(p.prepare(saved));
    expect(p.capture()).toEqual(saved);
    expect(model.cancel(1, 'owner')).toBeNull();
  });

  it.each([
    (s: StorageState) => { s.nextSeq = 1.5; },
    (s: StorageState) => { s.reservationEpoch = -1; },
    (s: StorageState) => { s.slots[0].mu = { id: 2 } as never; },
    (s: StorageState) => { s.slots[0].mu!.gen = 0.5; },
    (s: StorageState) => { s.slots[1] = structuredClone(s.slots[0]); },
    (s: StorageState) => { s.slots[2].reservation++; },
    (s: StorageState) => { s.slots[2].owner = null; },
    (s: StorageState) => { s.slots[0].key = 42 as never; },
  ])('rejects malformed state atomically', corrupt => {
    const model = create();
    model.occupy(0, { id: 1, gen: 0 }, 0, 'key'); model.reserve(2, 'owner');
    const p = storageSnapshotParticipant('#rack', () => model);
    const before = JSON.stringify(model.state);
    const incoming = p.capture() as StorageState;
    corrupt(incoming);
    expect(p.validate(incoming as unknown as SnapshotJson).length).toBeGreaterThan(0);
    expect(() => p.prepare(incoming as unknown as SnapshotJson)).toThrow();
    expect(JSON.stringify(model.state)).toBe(before);
    expect(model.stockByKey('key')).toBe(1);
  });
});

it('restores an occupied outbound reservation and validates its owner, epoch and uniqueness', () => {
  const model = create(); model.occupy(0, { id: 7, gen: 2 }, 0, 'pallet');
  const token = model.reserve(0, '#dispatcher') as number;
  expect(token).toBeGreaterThan(0);
  const p = storageSnapshotParticipant('#rack', () => model);
  const saved = p.capture() as StorageState;
  expect(p.validate(saved as unknown as SnapshotJson)).toEqual([]);
  for (const corrupt of [
    (s: StorageState) => { s.slots[0].owner = null; },
    (s: StorageState) => { s.slots[0].reservation++; },
    (s: StorageState) => { s.reservationEpoch++; },
    (s: StorageState) => { s.slots[1].reservation = token; s.slots[1].owner = '#other'; },
  ]) {
    const invalid = structuredClone(saved); corrupt(invalid);
    expect(() => p.prepare(invalid as unknown as SnapshotJson)).toThrow();
    expect(p.capture()).toEqual(saved);
  }
  model.reset();
  p.commit(p.prepare(saved as unknown as SnapshotJson));
  expect(model.vacate(0)).toBe('SlotReserved');
  expect(model.vacate(0, token)).toEqual({ id: 7, gen: 2 });
  expect(model.cancel(token, '#dispatcher')).toBe('UnknownReservation');
});
