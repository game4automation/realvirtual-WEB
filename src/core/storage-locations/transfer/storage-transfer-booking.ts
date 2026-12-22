// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getComponentInstances } from '../../engine/rv-component-instances';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import { fieldReferenceContext } from '../../engine/rv-reference-context';
import { getSchemaDefaults } from '../../engine/rv-component-registry';
import type { MaterialFlowSelf } from '../../material-flow/material-flow-self';
import { RVStorageLocations } from '../rv-storage-locations';
import type { StorageError, RVStorageModel } from '../rv-storage-model';
import { clearProblem, reportProblem } from '../../hmi/problems-store';
import { HANDSHAKE_FAULT, type HandshakeBookingResult } from './storage-transfer-handshake';

/** Exported vocabulary also makes helper-reported codes visible to the Problems scanner. */
export const STORAGE_TRANSFER_PROBLEM_CODES = Object.freeze({
  configuration: 'storage-transfer-configuration',
  duplicateGroup: 'storage-transfer-duplicate-group',
});

/** Resolve authored addresses in their storing document (node-identity 1/4/5/9). */
export function transferReference(self: MaterialFlowSelf<any>, field: string): Object3D {
  const ref = self.root.userData.realvirtual?.StorageTransfer?.[field];
  if (!ref || typeof ref !== 'object' || typeof ref.address !== 'string') {
    throw new Error(`StorageTransfer${field}AddressRequired`);
  }
  const host = self.viewer as { registry?: Pick<NodeRegistry, 'resolveRef'> | null };
  const resolved = host.registry?.resolveRef(self.root, ref, {
    context: fieldReferenceContext(self.root, 'StorageTransfer', field),
  });
  if (!resolved || resolved.status !== 'resolved') {
    throw new Error(`StorageTransfer${field}Unresolved:${resolved?.status ?? 'no-registry'}`);
  }
  return resolved.node;
}

export function resolveTransferStorage(self: MaterialFlowSelf<any>): RVStorageLocations {
  const node = transferReference(self, 'Storage');
  const storage = getComponentInstances(node).find(c => c instanceof RVStorageLocations);
  if (!(storage instanceof RVStorageLocations)) throw new Error('StorageTransferStorageComponentMissing');
  void storage.model;
  return storage;
}

export function transferGroup(self: MaterialFlowSelf<any>): number {
  // Unlike DES's seeded prop bag, toBehavior's continuous self.prop is empty.
  // Sample authored configuration on setup/reset, using the schema default.
  const group = self.mode === 'continuous'
    ? self.root.userData.realvirtual?.StorageTransfer?.Group ?? getSchemaDefaults('StorageTransfer').Group
    : self.prop.Group;
  if (typeof group !== 'number' || !Number.isInteger(group) || group < 0 || group > 999) {
    throw new Error('StorageTransferInvalidGroup');
  }
  return group;
}

export function transferBookingResult(error: StorageError | null): HandshakeBookingResult {
  if (error === null) return { ok: true };
  const fault = error === 'SlotOccupied' ? HANDSHAKE_FAULT.PLACE_OCCUPIED
    : error === 'SlotEmpty' ? HANDSHAKE_FAULT.PLACE_EMPTY
    : error === 'IndexOutOfRange' ? HANDSHAKE_FAULT.PLACE_OUT_OF_RANGE
    : error === 'SlotDisabled' ? HANDSHAKE_FAULT.PLACE_NOT_IN_GROUP
    : error === 'SlotReserved' || error === 'UnknownReservation' || error === 'ReservationOwnerMismatch'
      ? HANDSHAKE_FAULT.PLACE_RESERVED : HANDSHAKE_FAULT.BOOKING_FAILED;
  return { ok: false, fault };
}

/** Runtime ownership is scoped to an occupancy lifetime, never a display name. */
const groupOwners = new WeakMap<RVStorageModel, Map<number, { root: Object3D; release: () => void }>>();
const groupReleased = new Set<(model: RVStorageModel, group: number) => void>();
/** Feature-owned lifecycle notification, never a signal or a per-tick retry. */
export function onTransferGroupReleased(listener: (model: RVStorageModel, group: number) => void): () => void {
  groupReleased.add(listener);
  return () => { groupReleased.delete(listener); };
}
export function claimTransferGroup(self: MaterialFlowSelf<any>, storage: RVStorageLocations, group: number): (() => void) | null {
  const model = storage.model;
  let owners = groupOwners.get(model);
  if (!owners) groupOwners.set(model, owners = new Map());
  const previous = owners.get(group);
  if (previous && previous.root !== self.root) {
    transferProblem(self, 'duplicateGroup',
      `Group ${group} of storage ${storage.node.name} is already served by ${previous.root.name}; ${self.root.name} stays inactive.`);
    return null;
  }
  const entry = { root: self.root, release: () => {
    if (owners!.get(group) !== entry) return;
    owners!.delete(group);
    // Let an owner's synchronous reset reclaim first. A removed owner instead
    // wakes the feature's waiting transfers after teardown has finished.
    queueMicrotask(() => { for (const listener of groupReleased) listener(model, group); });
  } };
  owners.set(group, entry);
  clearTransferProblem(self);
  return entry.release;
}

function problemId(self: MaterialFlowSelf<any>): string {
  const host = self.viewer as { registry?: Pick<NodeRegistry, 'getAddressForNode'> | null };
  return `storage-transfer:${host.registry?.getAddressForNode(self.root) ?? self.root.uuid}`;
}
export function clearTransferProblem(self: MaterialFlowSelf<any>): void { clearProblem(problemId(self)); }
export function transferProblem(self: MaterialFlowSelf<any>, kind: keyof typeof STORAGE_TRANSFER_PROBLEM_CODES, detail: string): void {
  reportProblem({ id: problemId(self), code: STORAGE_TRANSFER_PROBLEM_CODES[kind], severity: 'error', title: 'Storage transfer inactive',
    detail: `${self.root.name}: ${detail}`, componentType: 'StorageTransfer' });
}

/** O(1) facts for the requested slot, with no place-count-sized temporary array. */
export function transferPlaceFacts(storage: RVStorageLocations, group: number, slot: number) {
  const place = storage.model.state.slots[slot];
  return place ? { inGroup: storage.groupOf(slot) === group, enabled: true,
    occupied: place.mu !== null, reservation: place.reservation } : undefined;
}
