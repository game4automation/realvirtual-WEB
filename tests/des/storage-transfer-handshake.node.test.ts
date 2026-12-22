// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import {
  HANDSHAKE_FAULT as F, createHandshakeState, handshakeOutputs, reset, restore, stepHandshake,
  type HandshakeBooking, type HandshakeBookingResult, type HandshakeFacts, type HandshakeFailure,
  type HandshakeInputs, type HandshakeKind, type HandshakeState,
} from '../../src/core/storage-locations/transfer/storage-transfer-handshake';
import { RVStorageModel, type StorageMu } from '../../src/core/storage-locations/rv-storage-model';

const kinds = ['take', 'store', 'retrieve', 'drop'] as const;
const inputs = (changes: Partial<HandshakeInputs> = {}): HandshakeInputs => ({
  takeRequest: false, storeRequest: false, retrieveRequest: false, dropRequest: false,
  storeSlot: 0, retrieveSlot: 0, storeReservation: 0, retrieveReservation: 0, ...changes,
});
const request = (kind: HandshakeKind): HandshakeInputs => inputs({ [`${kind}Request`]: true });
const facts = (kind: HandshakeKind, changes: Partial<HandshakeFacts> = {}): HandshakeFacts => ({
  infeedOccupied: true, outfeedFree: true,
  carryPresent: kind === 'store' || kind === 'drop', carryStillGripped: false,
  placeFacts: slot => slot === 0 ? { inGroup: true, enabled: true, occupied: kind === 'retrieve', reservation: 0 } : undefined,
  ...changes,
});
const booking = () => ({
  take: vi.fn<HandshakeBooking['take']>(() => ({ ok: true })),
  occupy: vi.fn<HandshakeBooking['occupy']>(() => ({ ok: true })),
  vacate: vi.fn<HandshakeBooking['vacate']>(() => ({ ok: true })),
  drop: vi.fn<HandshakeBooking['drop']>(() => ({ ok: true })),
});
const method = (kind: HandshakeKind) => kind === 'store' ? 'occupy' : kind === 'retrieve' ? 'vacate' : kind;
const calls = (book: ReturnType<typeof booking>) => Object.values(book).reduce((n, fn) => n + fn.mock.calls.length, 0);
const effect = (kind: HandshakeKind) => kind === 'store' || kind === 'retrieve'
  ? { kind, slot: 0, reservation: 0 } : { kind };

describe.each(kinds)('%s level handshake', kind => {
  it('books only on idle -> acked; held levels latch; withdrawal rearms', () => {
    const book = booking(), initial = createHandshakeState(), high = request(kind), sample = facts(kind);
    const low = stepHandshake(initial, inputs(), sample, book);
    expect(low.state).toEqual(initial);
    expect(low.effects).toEqual([]);
    expect(calls(book)).toBe(0);

    const ack = stepHandshake(low.state, high, sample, book);
    expect(ack.state[kind]).toEqual({ phase: 'acked', fault: 0 });
    expect(ack.outputs[`${kind}Ack`]).toBe(true);
    expect(ack.outputs.fault).toBe(0);
    expect(ack.effects).toEqual([effect(kind)]);
    expect(calls(book)).toBe(1);
    if (kind === 'store' || kind === 'retrieve') expect(book[method(kind)]).toHaveBeenCalledWith(0, 0);
    else expect(book[method(kind)]).toHaveBeenCalledWith();

    for (let i = 0; i < 3; i++) {
      // Changed payload and now-invalid facts cannot cause a repeated booking.
      const held = stepHandshake(ack.state, { ...high, storeSlot: 99, retrieveSlot: 99 },
        facts(kind, { infeedOccupied: false, outfeedFree: false, carryPresent: !sample.carryPresent }), book);
      expect(held.state).toEqual(ack.state);
      expect(held.outputs).toEqual(ack.outputs);
      expect(held.effects).toEqual([]);
    }
    expect(calls(book)).toBe(1);
    const released = stepHandshake(ack.state, inputs(), sample, book);
    expect(released.state[kind]).toEqual({ phase: 'idle', fault: 0 });
    expect(released.outputs[`${kind}Ack`]).toBe(false);
    expect(released.outputs.fault).toBe(0);
    expect(released.effects).toEqual([]);
    expect(calls(book)).toBe(1);
    expect(stepHandshake(released.state, high, sample, book).effects).toEqual([effect(kind)]);
    expect(calls(book)).toBe(2);
    expect(initial).toEqual(createHandshakeState());
  });

  it('latches an atomic booking rejection until withdrawal, then permits retry', () => {
    const book = booking(), high = request(kind), sample = facts(kind);
    book[method(kind)].mockReturnValueOnce({ ok: false, fault: F.BOOKING_FAILED });
    const failed = stepHandshake(createHandshakeState(), high, sample, book);
    expect(failed.state[kind]).toEqual({ phase: 'fault', fault: F.BOOKING_FAILED });
    expect(failed.outputs.fault).toBe(F.BOOKING_FAILED);
    expect(failed.outputs[`${kind}Ack`]).toBe(false);
    expect(failed.effects).toEqual([]);
    expect(calls(book)).toBe(1);
    const held = stepHandshake(failed.state, high, sample, book);
    expect(held.state).toEqual(failed.state);
    expect(held.effects).toEqual([]);
    expect(calls(book)).toBe(1);
    const cleared = stepHandshake(held.state, inputs(), sample, book);
    expect(cleared.state[kind].phase).toBe('idle');
    expect(cleared.outputs.fault).toBe(0);
    expect(stepHandshake(cleared.state, high, sample, book).state[kind].phase).toBe('acked');
    expect(calls(book)).toBe(2);
  });

  it('reset blocks a high request from any prior phase until it goes low', () => {
    const high = request(kind), sample = facts(kind), book = booking();
    for (const channel of [
      { phase: 'idle', fault: 0 }, { phase: 'acked', fault: 0 },
      { phase: 'fault', fault: F.PLACE_RESERVED }, { phase: 'blocked', fault: 0 },
    ] as const) {
      const before: HandshakeState = { ...createHandshakeState(), [kind]: channel };
      const blocked = reset(before, high);
      expect(blocked[kind]).toEqual({ phase: 'blocked', fault: 0 });
      expect(handshakeOutputs(blocked)).toEqual(handshakeOutputs(createHandshakeState()));
      for (let i = 0; i < 2; i++) {
        const held = stepHandshake(blocked, high, sample, book);
        expect(held.state).toEqual(blocked);
        expect(held.effects).toEqual([]);
      }
      expect(reset(before, inputs())).toEqual(createHandshakeState());
      expect(before[kind]).toEqual(channel);
    }
    expect(calls(book)).toBe(0);
    const released = stepHandshake(reset(createHandshakeState(), high), inputs(), sample, book);
    expect(released.state).toEqual(createHandshakeState());
    expect(stepHandshake(released.state, high, sample, book).state[kind].phase).toBe('acked');
    expect(calls(book)).toBe(1);
  });

  it('restores acked, blocked and fault from JSON without rebooking held requests', () => {
    const book = booking(), high = request(kind), sample = facts(kind);
    for (const channel of [
      { phase: 'acked', fault: 0 }, { phase: 'blocked', fault: 0 },
      { phase: 'fault', fault: F.PLACE_RESERVED },
    ] as const) {
      const saved: HandshakeState = { ...createHandshakeState(), [kind]: channel };
      const restored = restore(JSON.parse(JSON.stringify(saved)) as HandshakeState);
      expect(restored).toEqual(saved);
      const held = stepHandshake(restored, high, sample, book);
      expect(held.state).toEqual(saved);
      expect(held.outputs).toEqual(handshakeOutputs(saved));
      expect(held.effects).toEqual([]);
      expect(stepHandshake(restored, inputs(), sample, book).state).toEqual(createHandshakeState());
    }
    expect(calls(book)).toBe(0);
    const restoredIdle = restore(createHandshakeState());
    expect(stepHandshake(restoredIdle, high, sample, book).state[kind].phase).toBe('acked');
    expect(calls(book)).toBe(1);
  });
});

describe('booking preconditions', () => {
  const failures: [HandshakeKind, Partial<HandshakeFacts>, HandshakeFailure][] = [
    ['take', { infeedOccupied: false }, F.INFEED_EMPTY],
    ['take', { carryPresent: true }, F.CARRY_OCCUPIED],
    ['store', { carryPresent: false }, F.CARRY_EMPTY],
    ['store', { carryStillGripped: true }, F.NOT_SET_DOWN],
    ['retrieve', { carryPresent: true }, F.CARRY_OCCUPIED],
    ['drop', { carryPresent: false }, F.CARRY_EMPTY],
    ['drop', { outfeedFree: false }, F.OUTFEED_OCCUPIED],
  ];
  it.each(failures)('%s refuses invalid carry/infeed/outfeed/grip facts (%j)', (kind, changes, fault) => {
    const book = booking(), high = request(kind);
    const failed = stepHandshake(createHandshakeState(), high, facts(kind, changes), book);
    expect(failed.state[kind]).toEqual({ phase: 'fault', fault });
    expect(failed.outputs.fault).toBe(fault);
    expect(failed.outputs[`${kind}Ack`]).toBe(false);
    expect(failed.effects).toEqual([]);
    // Fixing the fact with the request held must not clear the fault or retry.
    expect(stepHandshake(failed.state, high, facts(kind), book).state).toEqual(failed.state);
    expect(calls(book)).toBe(0);
    const cleared = stepHandshake(failed.state, inputs(), facts(kind), book);
    expect(cleared.outputs.fault).toBe(0);
    expect(stepHandshake(cleared.state, high, facts(kind), book).state[kind].phase).toBe('acked');
    expect(calls(book)).toBe(1);
  });

  describe.each(['store', 'retrieve'] as const)('%s place and reservation validation', kind => {
    it.each([-1, 1, 0.5, NaN, Infinity])('refuses slot %s before calling the booking model', slot => {
      const book = booking();
      const failed = stepHandshake(createHandshakeState(), { ...request(kind), [`${kind}Slot`]: slot }, facts(kind), book);
      expect(failed.outputs.fault).toBe(F.PLACE_OUT_OF_RANGE);
      expect(failed.effects).toEqual([]);
      expect(calls(book)).toBe(0);
    });

    it.each([
      [{ inGroup: false }, F.PLACE_NOT_IN_GROUP],
      [{ enabled: false }, F.PLACE_NOT_IN_GROUP],
      [{ occupied: kind !== 'retrieve' }, kind === 'retrieve' ? F.PLACE_EMPTY : F.PLACE_OCCUPIED],
    ] as const)('refuses unavailable place facts %j', (changes, fault) => {
      const book = booking(), sample = facts(kind);
      const failed = stepHandshake(createHandshakeState(), request(kind), {
        ...sample, placeFacts: slot => slot === 0 ? { ...sample.placeFacts(0)!, ...changes } : undefined,
      }, book);
      expect(failed.outputs.fault).toBe(fault);
      expect(failed.effects).toEqual([]);
      expect(calls(book)).toBe(0);
    });

    it.each([
      [0, 0, true], [42, 42, true], [42, 0, false], [42, 43, false],
      [0, 42, false], // Cancelled/reset token on an otherwise unreserved place.
      [4294967338, 42, false], // A new reset lifetime cannot use an old id.
      [0, -1, false], [0, 0.5, false], [0, NaN, false], [0, Number.MAX_SAFE_INTEGER + 1, false],
    ] as const)('place reservation %s and order id %s, accepted=%s', (reserved, order, accepted) => {
      const book = booking(), sample = facts(kind);
      const result = stepHandshake(createHandshakeState(), { ...request(kind), [`${kind}Reservation`]: order }, {
        ...sample, placeFacts: slot => slot === 0 ? { ...sample.placeFacts(0)!, reservation: reserved } : undefined,
      }, book);
      expect(result.outputs.fault).toBe(accepted ? 0 : F.PLACE_RESERVED);
      expect(result.state[kind].phase).toBe(accepted ? 'acked' : 'fault');
      expect(result.effects).toHaveLength(accepted ? 1 : 0);
      expect(calls(book)).toBe(accepted ? 1 : 0);
      if (accepted) expect(book[method(kind)]).toHaveBeenCalledWith(0, order);
    });
  });

  it('books Store once after set-down, withdrawal and a fresh request', () => {
    const book = booking(), high = request('store');
    const failed = stepHandshake(createHandshakeState(), high, facts('store', { carryStillGripped: true }), book);
    expect(failed.outputs.fault).toBe(F.NOT_SET_DOWN);
    expect(stepHandshake(failed.state, high, facts('store'), book).state).toEqual(failed.state);
    expect(calls(book)).toBe(0);
    const low = stepHandshake(failed.state, inputs(), facts('store'), book);
    const ack = stepHandshake(low.state, high, facts('store'), book);
    expect(ack.effects).toEqual([{ kind: 'store', slot: 0, reservation: 0 }]);
    expect(stepHandshake(ack.state, high, facts('store'), book).effects).toEqual([]);
    expect(book.occupy).toHaveBeenCalledTimes(1);
  });
});

describe('shared state and booking boundary', () => {
  it('resets channels independently and restores their mixed snapshot unchanged', () => {
    const high = inputs({ takeRequest: true, retrieveRequest: true });
    const mixed = reset(createHandshakeState(), high);
    expect(mixed.take.phase).toBe('blocked');
    expect(mixed.retrieve.phase).toBe('blocked');
    expect(mixed.store.phase).toBe('idle');
    expect(mixed.drop.phase).toBe('idle');
    expect(restore(mixed)).toEqual(mixed);
  });

  it('evaluates simultaneous requests with fresh facts, one per step', () => {
    const book = booking(), high = inputs({ takeRequest: true, retrieveRequest: true });
    const first = stepHandshake(createHandshakeState(), high, facts('take'), book);
    expect(first.state.take.phase).toBe('acked');
    expect(first.state.retrieve.phase).toBe('idle');
    expect(first.effects).toEqual([{ kind: 'take' }]);
    const second = stepHandshake(first.state, high, facts('retrieve', { carryPresent: true }), book);
    expect(second.state.retrieve).toEqual({ phase: 'fault', fault: F.CARRY_OCCUPIED });
    expect(second.outputs.takeAck).toBe(true);
    expect(second.effects).toEqual([]);
    expect(book.take).toHaveBeenCalledTimes(1);
    expect(book.vacate).not.toHaveBeenCalled();
  });

  it('reports latched faults in fixed order and reveals the remaining fault on withdrawal', () => {
    const book = booking();
    const high = inputs({ takeRequest: true, dropRequest: true });
    const first = stepHandshake(createHandshakeState(), high, facts('take', { infeedOccupied: false }), book);
    const second = stepHandshake(first.state, high, facts('drop', { outfeedFree: false }), book);
    expect(second.state.take.fault).toBe(F.INFEED_EMPTY);
    expect(second.state.drop.fault).toBe(F.OUTFEED_OCCUPIED);
    expect(second.outputs.fault).toBe(F.INFEED_EMPTY);
    const cleared = stepHandshake(second.state, request('drop'), facts('drop'), book);
    expect(cleared.outputs.fault).toBe(F.OUTFEED_OCCUPIED);
    expect(stepHandshake(cleared.state, inputs(), facts('drop'), book).outputs.fault).toBe(0);
    expect(calls(book)).toBe(0);
  });

  it('does not mutate frozen state, inputs or facts; identical samples produce identical results', () => {
    const initial = createHandshakeState();
    for (const kind of kinds) Object.freeze(initial[kind]);
    Object.freeze(initial);
    const high = Object.freeze(request('store')), base = facts('store');
    const place = Object.freeze(base.placeFacts(0)!);
    const sample = Object.freeze({ ...base, placeFacts: (slot: number) => slot === 0 ? place : undefined });
    const first = stepHandshake(initial, high, sample, booking());
    expect(stepHandshake(initial, high, sample, booking())).toEqual(first);
    expect(initial).toEqual(createHandshakeState());
    expect(reset(initial, high).store.phase).toBe('blocked');
    expect(restore(initial)).toEqual(initial);
  });

  it('moves Take -> Store -> Retrieve -> Drop through an injected model, preserving MU identity', () => {
    const model = new RVStorageModel({ groups: [0] }, [0]);
    const a = { id: 1, gen: 2 }, b = { id: 2, gen: 1 };
    let infeed: StorageMu | null = a, carry: StorageMu | null = null, outfeed: StorageMu | null = null;
    const token = model.reserve(0, '#transfer') as number;
    const moves: string[] = [];
    const ok = (): HandshakeBookingResult => ({ ok: true });
    const book: HandshakeBooking = {
      take: () => { carry = infeed; infeed = null; moves.push('take'); return ok(); },
      occupy: (slot, reservation) => {
        const error = model.occupy(slot, carry!, reservation);
        if (error) return { ok: false, fault: F.BOOKING_FAILED };
        carry = null; moves.push('store'); return ok();
      },
      vacate: (slot, reservation) => {
        const mu = model.vacate(slot, reservation);
        if (typeof mu === 'string') return { ok: false, fault: F.BOOKING_FAILED };
        carry = { ...mu }; moves.push('retrieve'); return ok();
      },
      drop: () => { outfeed = carry; carry = null; moves.push('drop'); return ok(); },
    };
    const sample = (): HandshakeFacts => ({
      infeedOccupied: infeed !== null, carryPresent: carry !== null, outfeedFree: outfeed === null,
      carryStillGripped: false,
      placeFacts: slot => {
        const s = model.state.slots[slot];
        return s ? { inGroup: true, enabled: true, occupied: s.mu !== null, reservation: s.reservation } : undefined;
      },
    });
    let state = createHandshakeState();
    for (const kind of kinds) {
      const high = kind === 'store' ? { ...request(kind), storeReservation: token } : request(kind);
      const before = sample();
      const result = stepHandshake(state, high, before, book);
      state = result.state;
      expect(state[kind].phase).toBe('acked');
      expect(result.effects).toHaveLength(1);
      expect(stepHandshake(state, high, sample(), book).effects).toEqual([]);
      expect(stepHandshake(restore(JSON.parse(JSON.stringify(state)) as HandshakeState), high, sample(), book).effects).toEqual([]);
      if (kind === 'take') { expect(carry).toEqual(a); infeed = b; }
      if (kind === 'store') { expect(model.state.slots[0].mu).toEqual(a); expect(carry).toBeNull(); }
      if (kind === 'retrieve') { expect(model.stock()).toBe(0); expect(carry).toEqual(a); }
      state = stepHandshake(state, inputs(), sample(), book).state;
    }
    expect(moves).toEqual(['take', 'store', 'retrieve', 'drop']);
    expect(outfeed).toEqual(a);
    expect(infeed).toEqual(b);
    expect(carry).toBeNull();
    expect(model.stock()).toBe(0);
    expect(state).toEqual(createHandshakeState());
  });
});
