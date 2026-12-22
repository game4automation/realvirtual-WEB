// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Stable integer values for the PLC Fault feedback level. */
export const HANDSHAKE_FAULT = {
  NONE: 0,
  INFEED_EMPTY: 1,
  CARRY_OCCUPIED: 2,
  CARRY_EMPTY: 3,
  PLACE_OUT_OF_RANGE: 4,
  PLACE_NOT_IN_GROUP: 5, // Includes disabled places.
  PLACE_OCCUPIED: 6,
  PLACE_EMPTY: 7,
  PLACE_RESERVED: 8, // Foreign, cancelled, stale or invalid reservation id.
  OUTFEED_OCCUPIED: 9,
  NOT_SET_DOWN: 10, // Store requires carryStillGripped === false.
  BOOKING_FAILED: 11, // Other failures reported by the injected booking model.
} as const;

export type HandshakeFault = typeof HANDSHAKE_FAULT[keyof typeof HANDSHAKE_FAULT];
export type HandshakeFailure = Exclude<HandshakeFault, 0>;
export type HandshakeKind = 'take' | 'store' | 'retrieve' | 'drop';
export type HandshakeChannelState =
  | { readonly phase: 'idle' | 'acked' | 'blocked'; readonly fault: 0 }
  | { readonly phase: 'fault'; readonly fault: HandshakeFailure };
/** Snapshot data only: no callbacks, signal handles, scene nodes or MU references. */
export type HandshakeState = Readonly<Record<HandshakeKind, HandshakeChannelState>>;

/** PLC outputs, sampled as levels by the caller through its schema signal slots. */
export interface HandshakeInputs {
  readonly takeRequest: boolean;
  readonly storeRequest: boolean;
  readonly retrieveRequest: boolean;
  readonly dropRequest: boolean;
  /** Zero-based indices in the caller's storage model, not node identities. */
  readonly storeSlot: number;
  readonly retrieveSlot: number;
  /** 0 means no reservation; positive ids must match the selected place exactly. */
  readonly storeReservation: number;
  readonly retrieveReservation: number;
}

export interface HandshakePlaceFacts {
  readonly inGroup: boolean;
  readonly enabled: boolean;
  readonly occupied: boolean;
  readonly reservation: number;
}
/** A consistent sample taken before each step; no runtime model imports are needed. */
export interface HandshakeFacts {
  readonly infeedOccupied: boolean;
  readonly outfeedFree: boolean;
  readonly carryPresent: boolean;
  readonly carryStillGripped: boolean;
  /** Read only the requested slot; undefined means outside the storage. */
  readonly placeFacts: (slot: number) => HandshakePlaceFacts | undefined;
}

export type HandshakeBookingResult = { readonly ok: true }
  | { readonly ok: false; readonly fault: HandshakeFailure };

/**
 * Synchronous, atomic booking attempts. A failed attempt must change nothing.
 * Successful callbacks perform the move exactly once; effects describe that move
 * for logging/pose updates, and must not cause a second booking. The caller owns
 * the infeed/carry MU identity (id + generation), captured by take and retained
 * through store/drop; a later infeed arrival must never replace the carry.
 * occupy/vacate adapt RVStorageModel, translating its error results to fault codes.
 */
export interface HandshakeBooking {
  take(): HandshakeBookingResult;
  occupy(slot: number, reservation: number): HandshakeBookingResult;
  vacate(slot: number, reservation: number): HandshakeBookingResult;
  drop(): HandshakeBookingResult;
}

export interface HandshakeOutputs {
  readonly takeAck: boolean;
  readonly storeAck: boolean;
  readonly retrieveAck: boolean;
  readonly dropAck: boolean;
  /** First latched channel fault in take/store/retrieve/drop order; 0 if none. */
  readonly fault: HandshakeFault;
}
export type HandshakeEffect = { readonly kind: 'take' | 'drop' }
  | { readonly kind: 'store' | 'retrieve'; readonly slot: number; readonly reservation: number };
export interface HandshakeStepResult {
  readonly state: HandshakeState;
  readonly outputs: HandshakeOutputs;
  readonly effects: readonly HandshakeEffect[];
}

const KINDS: readonly HandshakeKind[] = ['take', 'store', 'retrieve', 'drop'];
const idle = (): HandshakeChannelState => ({ phase: 'idle', fault: 0 });
const requested = (inputs: HandshakeInputs, kind: HandshakeKind): boolean => inputs[`${kind}Request`];

export function createHandshakeState(): HandshakeState {
  return { take: idle(), store: idle(), retrieve: idle(), drop: idle() };
}

/**
 * PLC inputs as levels. The adapter publishes these on every required replay too,
 * even when unchanged, using its identified writer (signals rules 1, 2, 4, 6, 7).
 * This module neither binds signals nor writes to SignalStore.
 */
export function handshakeOutputs(state: HandshakeState): HandshakeOutputs {
  return {
    takeAck: state.take.phase === 'acked',
    storeAck: state.store.phase === 'acked',
    retrieveAck: state.retrieve.phase === 'acked',
    dropAck: state.drop.phase === 'acked',
    fault: KINDS.map(kind => state[kind].fault).find(code => code !== 0) ?? HANDSHAKE_FAULT.NONE,
  };
}

/** Reset is a new lifetime: clear all feedback and block each already-high request. */
export function reset(state: HandshakeState, inputsNow: HandshakeInputs): HandshakeState {
  const next = { ...state };
  for (const kind of KINDS) next[kind] = { phase: requested(inputsNow, kind) ? 'blocked' : 'idle', fault: 0 };
  return next;
}

/** Restore is deliberately distinct from reset; the caller validates its snapshot. */
export function restore(state: HandshakeState): HandshakeState {
  return {
    take: { ...state.take }, store: { ...state.store },
    retrieve: { ...state.retrieve }, drop: { ...state.drop },
  };
}

function placeFault(facts: HandshakeFacts, slot: number, reservation: number, occupied: boolean): HandshakeFault {
  if (!Number.isInteger(slot) || slot < 0) return HANDSHAKE_FAULT.PLACE_OUT_OF_RANGE;
  const place = facts.placeFacts(slot);
  if (!place) return HANDSHAKE_FAULT.PLACE_OUT_OF_RANGE;
  if (!place.inGroup || !place.enabled) return HANDSHAKE_FAULT.PLACE_NOT_IN_GROUP;
  if (place.occupied !== occupied) return occupied ? HANDSHAKE_FAULT.PLACE_EMPTY : HANDSHAKE_FAULT.PLACE_OCCUPIED;
  // A nonzero token on an unreserved place is stale, even though the place is free.
  if (!Number.isSafeInteger(reservation) || reservation < 0 || place.reservation !== reservation) {
    return HANDSHAKE_FAULT.PLACE_RESERVED;
  }
  return HANDSHAKE_FAULT.NONE;
}

function precondition(kind: HandshakeKind, inputs: HandshakeInputs, facts: HandshakeFacts): HandshakeFault {
  switch (kind) {
    case 'take':
      if (facts.carryPresent) return HANDSHAKE_FAULT.CARRY_OCCUPIED;
      return facts.infeedOccupied ? HANDSHAKE_FAULT.NONE : HANDSHAKE_FAULT.INFEED_EMPTY;
    case 'store':
      if (!facts.carryPresent) return HANDSHAKE_FAULT.CARRY_EMPTY;
      if (facts.carryStillGripped) return HANDSHAKE_FAULT.NOT_SET_DOWN;
      return placeFault(facts, inputs.storeSlot, inputs.storeReservation, false);
    case 'retrieve':
      if (facts.carryPresent) return HANDSHAKE_FAULT.CARRY_OCCUPIED;
      return placeFault(facts, inputs.retrieveSlot, inputs.retrieveReservation, true);
    case 'drop':
      if (!facts.carryPresent) return HANDSHAKE_FAULT.CARRY_EMPTY;
      return facts.outfeedFree ? HANDSHAKE_FAULT.NONE : HANDSHAKE_FAULT.OUTFEED_OCCUPIED;
  }
}

function effectFor(kind: HandshakeKind, inputs: HandshakeInputs): HandshakeEffect {
  switch (kind) {
    case 'store': return { kind, slot: inputs.storeSlot, reservation: inputs.storeReservation };
    case 'retrieve': return { kind, slot: inputs.retrieveSlot, reservation: inputs.retrieveReservation };
    default: return { kind };
  }
}

/**
 * Level-based four-phase handshakes shared by DES and continuous mode. No input
 * or previous state is mutated. The only external operations are injected books.
 * A held ack/fault/blocked never rechecks facts or attempts booking. Withdrawal
 * clears that channel immediately. A successful idle -> acked emits one effect;
 * rejection latches fault without an effect or any successful booking.
 *
 * At most one new request is evaluated per step, in take/store/retrieve/drop
 * order. Other idle requests remain pending until the next step with fresh
 * facts. This prevents simultaneous requests from consuming the same carry or
 * place based on an obsolete sample. All withdrawals are processed every step.
 */
export function stepHandshake(
  state: HandshakeState, inputs: HandshakeInputs, facts: HandshakeFacts, book: HandshakeBooking,
): HandshakeStepResult {
  const next = { ...state };
  const effects: HandshakeEffect[] = [];
  let evaluated = false;
  for (const kind of KINDS) {
    if (!requested(inputs, kind)) {
      next[kind] = idle();
      continue;
    }
    if (state[kind].phase !== 'idle' || evaluated) continue;
    evaluated = true;
    let fault = precondition(kind, inputs, facts);
    if (fault === HANDSHAKE_FAULT.NONE) {
      const result = kind === 'take' ? book.take()
        : kind === 'store' ? book.occupy(inputs.storeSlot, inputs.storeReservation)
        : kind === 'retrieve' ? book.vacate(inputs.retrieveSlot, inputs.retrieveReservation)
        : book.drop();
      if (!result.ok) fault = result.fault;
    }
    if (fault !== HANDSHAKE_FAULT.NONE) next[kind] = { phase: 'fault', fault };
    else {
      next[kind] = { phase: 'acked', fault: 0 };
      effects.push(effectFor(kind, inputs));
    }
  }
  return { state: next, outputs: handshakeOutputs(next), effects };
}
