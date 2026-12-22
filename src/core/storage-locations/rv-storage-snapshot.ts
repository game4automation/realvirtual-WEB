// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Snapshottable, SnapshotJson } from '../sdk/rv-snapshot-contract-types';
import type { RVStorageModel, StorageState } from './rv-storage-model';

const integer = (n: unknown, min = 0): n is number => Number.isSafeInteger(n) && (n as number) >= min;

/** Address is the full node occurrence address, never its display name. */
export function storageSnapshotParticipant(address: string, model: () => RVStorageModel): Snapshottable {
  const prepare = (json: SnapshotJson): (() => void) => {
    const fail = (reason: string): never => { throw new Error(`StorageLocations ${address}: ${reason}`); };
    const state = json as unknown as StorageState;
    if (!state || !Array.isArray(state.slots)) fail('invalid slots');
    if (state.slots.length !== model().state.slots.length) fail(`place count mismatch: snapshot ${state.slots.length}, current ${model().state.slots.length}`);
    if (!integer(state.nextSeq, 1) || !integer(state.nextReservation, 1) || state.nextReservation > 4294967296
      || !integer(state.reservationEpoch)) fail('invalid counters or reservation epoch');
    const mus = new Set<string>(), reservations = new Set<number>(), sequences = new Set<number>();
    for (const slot of state.slots) {
      if (!slot || !integer(slot.seq) || !integer(slot.reservation)
        || (slot.owner !== null && typeof slot.owner !== 'string')
        || (slot.key !== undefined && slot.key !== null && (typeof slot.key !== 'string' || !slot.key || slot.key.length > 256))) fail('invalid slot');
      if (slot.mu !== null) {
        if (!slot.mu || !integer(slot.mu.id) || !integer(slot.mu.gen)) fail('invalid MU reference: expected integer {id, gen}');
        const identity = `${slot.mu.id}:${slot.mu.gen}`;
        if (mus.has(identity) || sequences.has(slot.seq) || !slot.seq || slot.seq >= state.nextSeq) fail('invalid or duplicate occupied slot');
        mus.add(identity); sequences.add(slot.seq);
      } else if (slot.seq || slot.key != null) fail('empty slot has occupancy data');
      if (slot.reservation) {
        const counter = slot.reservation - state.reservationEpoch * 4294967296;
        if (!integer(counter, 1) || counter >= state.nextReservation || reservations.has(slot.reservation)
          || slot.owner === null) fail('invalid or duplicate reservation');
        reservations.add(slot.reservation);
      } else if (slot.owner !== null) fail('owner without reservation');
    }
    return model().prepareRestore(structuredClone(state));
  };
  return {
    key: address, version: 1,
    capture: () => structuredClone(model().state),
    validate: json => { try { prepare(json); return []; } catch (error) { return [String(error)]; } },
    prepare,
    commit: prepared => { (prepared as () => void)(); },
  };
}
