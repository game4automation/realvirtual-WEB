// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { RVStorageModel, type StorageState } from '../../src/core/storage-locations/rv-storage-model';
import { gridSlots, gridTravelCosts } from '../../src/core/storage-locations/rv-storage-strategy';

const places = { groups: [0, 0, 0, 1], enabled: [true, true, false, true] };
const costs = [2, 1, 0, 0];
const mu = { id: 5, gen: 1 };
describe('storage state and indexes', () => {
  it('enforces booking, ownership, stale tokens and MU identity', () => {
    const m = new RVStorageModel(places, costs);
    const token = m.reserve(1, 'A') as number;
    expect(token).toBeGreaterThan(0);
    expect(m.reserve(1, 'B')).toBe('SlotReserved');
    expect(m.occupy(1, mu, 0)).toBe('SlotReserved');
    expect(m.cancel(token, 'B')).toBe('ReservationOwnerMismatch');
    expect(m.occupy(0, mu, token)).toBe('UnknownReservation');
    expect(m.occupy(1, mu, token)).toBeNull();
    expect(m.cancel(token, 'A')).toBe('UnknownReservation');
    expect(m.occupy(1, mu)).toBe('SlotOccupied');
    const outbound = m.reserve(1, 'A') as number;
    expect(outbound).toBeGreaterThan(0);
    expect(m.vacate(1)).toBe('SlotReserved');
    expect(m.cancel(outbound, 'A')).toBeNull();
    expect(m.findFree(0, 'NearestFree')).toBe(0);
    expect(m.occupy(0, mu)).toBe('MuAlreadyStored');
    expect(m.occupy(0, { id: 5, gen: 2 })).toBeNull();
    expect(m.stock()).toBe(2); expect(m.fill(0)).toBe(1);
    expect(m.slotOf(mu)).toBe(1);
    expect(m.vacate(1)).toEqual(mu);
    expect(m.vacate(1)).toBe('SlotEmpty');
    expect(m.slotOf(mu)).toBe(-1);
    const cancelled = m.reserve(1, 'A') as number;
    expect(m.cancel(cancelled, 'A')).toBeNull();
    expect(m.occupy(1, mu, cancelled)).toBe('UnknownReservation');
    const old = m.reserve(1, 'A') as number;
    m.reset();
    const fresh = m.reserve(1, 'A') as number;
    expect(fresh).not.toBe(old);
    expect(m.occupy(1, mu, old)).toBe('SlotReserved');
    expect(m.cancel(old, 'A')).toBe('UnknownReservation');
    expect(m.cancel(fresh, 'A')).toBeNull();
    expect(m.occupy(1, mu, old)).toBe('UnknownReservation');
    expect(m.state.nextSeq).toBe(1); expect(m.stock()).toBe(0);
    for (const slot of [-1, 4, 0.5]) {
      expect(m.occupy(slot, mu)).toBe('IndexOutOfRange');
      expect(m.vacate(slot)).toBe('IndexOutOfRange');
      expect(m.reserve(slot, 'A')).toBe('IndexOutOfRange');
      expect(m.describe(slot)).toBe('IndexOutOfRange');
    }
    expect(m.occupy(2, mu)).toBe('SlotDisabled');
    expect(m.reserve(2, 'A')).toBe('SlotDisabled');
    expect(m.occupy(0, { id: NaN, gen: 0 })).toBe('InvalidMu');
    expect(m.findFree(99, 'NearestFree')).toBe('UnknownGroup');
    expect(m.locate(99, 'Fifo')).toBe('UnknownGroup');
    m.state.nextSeq = Number.MAX_SAFE_INTEGER;
    expect(m.occupy(0, mu)).toBe('CounterExhausted');
    m.state.nextReservation = 4294967296;
    expect(m.reserve(0, 'A')).toBe('CounterExhausted');
  });
  it('rebuilds indexes from JSON with the same subsequent behavior', () => {
    const a = new RVStorageModel(places, costs);
    a.occupy(0, mu); const token = a.reserve(1, 'owner') as number;
    const b = new RVStorageModel(places, costs, JSON.parse(JSON.stringify(a.state)) as StorageState);
    for (const m of [a, b]) {
      expect(m.locate(0, 'Fifo')).toBe(0);
      expect(m.findFree(0, 'NearestFree')).toBe('GroupFull');
      expect(m.cancel(token, 'other')).toBe('ReservationOwnerMismatch');
      expect(m.occupy(1, { id: 9, gen: 2 }, token)).toBeNull();
      expect(m.vacate(0)).toEqual(mu);
    }
    expect(b.state).toEqual(a.state);
    expect(() => new RVStorageModel(places, costs, { ...a.state, slots: [] })).toThrow('InvalidSnapshot');
  });
  it('uses handover travel time, skips reservations and disabled slots', () => {
    const c = { aisles: 4, columns: 10, levels: 6, sides: 2 as const, aislePitch: 4000,
      columnPitch: 1900, levelPitch: 1600, firstColumnOffset: 1900, firstLevelOffset: 0, sideDepth: 1200 };
    const p = gridSlots(c); const cost = gridTravelCosts(c, { speed: 3000, acceleration: 500 }, { speed: 1000, acceleration: 500 });
    if (typeof p === 'string' || typeof cost === 'string') throw new Error('Invalid fixture');
    const m = new RVStorageModel(p, cost);
    // Column zero takes 2*sqrt(1900/500) = 3.8987 s; level one takes
    // 2*sqrt(1600/500) = 3.5777 s, so both levels tie. Slot index breaks ties.
    for (let g = 0; g < 4; g++) {
      const start = g * 120;
      expect(m.findFree(g, 'NearestFree')).toBe(start);
      m.reserve(start, 'A');
      expect(m.findFree(g, 'NearestFree')).toBe(start + 1);
    }
    const n = new RVStorageModel(places, costs);
    expect(n.findFree(0, 'NearestFree')).toBe(1);
    n.occupy(1, mu); n.occupy(0, { id: 6, gen: 1 });
    expect(n.findFree(0, 'NearestFree')).toBe('GroupFull');
    expect(n.locate(0, 'Fifo')).toBe(1);
    n.vacate(1); n.occupy(1, { id: 7, gen: 1 });
    expect(n.locate(0, 'Fifo')).toBe(0);
  });
  it('samples uniformly indexed heaps with an injected deterministic generator', () => {
    const m = new RVStorageModel(places, costs, undefined, () => 0.75);
    expect(m.findFree(0, 'Random')).toBe(0);
    m.occupy(1, mu); m.occupy(0, { id: 6, gen: 1 });
    expect(m.locate(0, 'Random')).toBe(0);
    expect(new RVStorageModel(places, costs).findFree(0, 'Random')).toBe('InvalidRandom');
    expect(new RVStorageModel(places, costs, undefined, () => 1).findFree(0, 'Random')).toBe('InvalidRandom');
    expect(new RVStorageModel(places, costs).locate(0, 'Fifo')).toBe('GroupEmpty');
  });
  it('bounds 1000 queries and bookings on 24000 places by heap depth', () => {
    const n = 200 * 60 * 2;
    const m = new RVStorageModel({ groups: new Array<number>(n).fill(0) }, Array.from({ length: n }, (_, i) => i));
    const before = m.steps;
    for (let i = 0; i < 1000; i++) {
      expect(m.findFree(0, 'NearestFree')).toBe(i);
      expect(m.occupy(i, { id: i, gen: 1 })).toBeNull();
    }
    // Depth <=15: removal <=45 comparisons, insertion <=15, query 1.
    // 100000 allows ample headroom and is 240 times below a full scan.
    expect(m.steps - before).toBeLessThan(100000);
  });
});

describe('outbound reservations (2475 M4)', () => {
  it('requires the exact token, consumes it once, and keeps cancellation out of the free index', () => {
    const m = new RVStorageModel(places, costs);
    expect(m.occupy(1, mu, 0, 'pallet')).toBeNull();
    const token = m.reserve(1, '#retrieve') as number;
    expect(token).toBeGreaterThan(0);
    expect(m.reserve(1, '#other')).toBe('SlotReserved');
    const before = structuredClone(m.state);
    expect(m.vacate(1)).toBe('SlotReserved');
    expect(m.vacate(1, token + 1)).toBe('SlotReserved');
    expect(m.vacate(0, token)).toBe('SlotEmpty');
    expect(m.cancel(token, '#other')).toBe('ReservationOwnerMismatch');
    expect(m.state).toEqual(before);
    expect(m.stockByKey('pallet')).toBe(1);
    expect(m.cancel(token, '#retrieve')).toBeNull();
    expect(m.findFree(0, 'NearestFree')).toBe(0); // Occupied slot 1 stays unavailable.
    expect(m.vacate(1, token)).toBe('UnknownReservation');
    const fresh = m.reserve(1, '#retrieve') as number;
    expect(m.vacate(1, fresh)).toEqual(mu);
    expect(m.describe(1)).toMatchObject({ mu: null, reservation: 0, owner: null });
    expect(m.stockByKey('pallet')).toBe(0);
    expect(m.cancel(fresh, '#retrieve')).toBe('UnknownReservation');
    expect(m.findFree(0, 'NearestFree')).toBe(1);
    m.occupy(1, mu);
    const stale = m.reserve(1, '#retrieve') as number;
    m.reset(); m.occupy(1, mu);
    expect(m.vacate(1, stale)).toBe('UnknownReservation');
    expect(m.reserve(1, '#retrieve')).not.toBe(stale);
  });
});
