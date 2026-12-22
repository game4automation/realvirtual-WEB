// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Storage.ts -- `defineMaterialFlow` for the buffer/warehouse (Plan 194 P5, K4).
 *
 * Implements FIFO/LIFO/Priority buffering via the
 * unified `des` hooks. `kind:'storage'` ensures the unified architecture does
 * NOT silently ignore storage (Plan 194 K4). No clean continuous Storage
 * behaviour exists, so the `continuous` block is INERT — Storage is DES-ONLY.
 *
 * The retrieval strategy lives in the shared `logic` (mode-agnostic decision);
 * the `des` hooks express the timing/handshake. PRIVATE — DES-only wrapper,
 * imports only the PUBLIC material-flow types.
 *
 * Storage locations (2026-11-20, high-bay warehouse): with `SlotColumns > 0`
 * a stored MU is set down at its storage location instead of resting at the
 * Storage node — a plain MU at a pose, no proxy and no extra visual. The grid is
 * columns x levels x sides relative to the Storage node (Unity convention, mm,
 * converted once in setup); slot (0,0,0) is `SlotOrigin*`, the slot pose is the
 * point the MU ORIGIN sits on (the top edge of the shelf beam). Each MU takes
 * the lowest free location (kept in `mu.prop.__storageSlot`, so a snapshot
 * restore keeps the occupancy) and leaves it through the normal transfer.
 */

import { Vector3 } from 'three';
import { unityPositionToGltf } from '../../../core/engine/rv-coordinate-utils';

import {
  defineMaterialFlow,
  type MaterialFlowDefinition,
} from '../../../core/material-flow/define-material-flow';
import type {
  MaterialFlowSelf,
  MU,
} from '../../../core/material-flow/material-flow-self';

type StorageStrategy = 'FIFO' | 'LIFO' | 'Priority';

interface StorageLocal {
  discharging: boolean;
  again: boolean;
  strategy: StorageStrategy;
  autoRelease: boolean;
  autoReleaseDelay: number;
  /** Slot positions in the Storage node's LOCAL glTF frame (metres); empty = no locations. */
  slots: Vector3[];
}

/** DES MU fields this block writes beyond the public MU surface (rv-des-mu.ts). */
interface StoredMU extends MU {
  /** Pose cache used when a headless MU (FastForward) is materialised. */
  restoredPosition?: [number, number, number];
}

const _slotWorld = new Vector3();

type StorageSelf = MaterialFlowSelf<StorageLocal>;

function str(self: StorageSelf, key: string, def: string): string {
  const v = self.prop[key];
  return typeof v === 'string' ? v : def;
}
function num(self: StorageSelf, key: string, def: number): number {
  const v = self.prop[key];
  return typeof v === 'number' ? v : def;
}
function bool(self: StorageSelf, key: string, def: boolean): boolean {
  const v = self.prop[key];
  return typeof v === 'boolean' ? v : def;
}

function int(self: StorageSelf, key: string, def: number): number {
  const v = Math.round(num(self, key, def));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Build the location table once per setup (allocation outside the event path). */
function buildSlots(self: StorageSelf): Vector3[] {
  const columns = int(self, 'SlotColumns', 0);
  if (columns === 0) return [];
  const levels = Math.max(1, int(self, 'SlotLevels', 1));
  const sides = Math.max(1, int(self, 'SlotSides', 1));
  const pitchX = num(self, 'SlotPitchX', 1000);
  const pitchY = num(self, 'SlotPitchY', 800);
  const sideSpacing = num(self, 'SlotSideSpacing', 0);
  const ox = num(self, 'SlotOriginX', 0);
  const oy = num(self, 'SlotOriginY', 0);
  const oz = num(self, 'SlotOriginZ', 0);
  const out: Vector3[] = [];
  // Order: along a level first, then up, then the next side — the lowest free
  // index is the location nearest the origin of the bottom level.
  for (let side = 0; side < sides; side++) {
    for (let level = 0; level < levels; level++) {
      for (let col = 0; col < columns; col++) {
        out.push(unityPositionToGltf(
          (ox + col * pitchX) * 0.001,
          (oy + level * pitchY) * 0.001,
          (oz + side * sideSpacing) * 0.001,
        ));
      }
    }
  }
  return out;
}

function slotOf(mu: MU): number {
  const v = mu.prop?.__storageSlot;
  return typeof v === 'number' ? v : -1;
}

/** Put `mu` on the lowest free location; no-op without locations or when all are taken. */
function placeInSlot(self: StorageSelf, mu: MU): void {
  const slots = self.local.slots;
  if (slots.length === 0) return;
  let index = slotOf(mu);
  if (index < 0 || index >= slots.length) {
    index = -1;
    const mus = self.mus;
    for (let candidate = 0; candidate < slots.length && index < 0; candidate++) {
      let taken = false;
      for (let i = 0; i < mus.length; i++) {
        if (mus[i] !== mu && slotOf(mus[i]) === candidate) { taken = true; break; }
      }
      if (!taken) index = candidate;
    }
    if (index < 0) return;  // more MUs than locations: the extra ones rest at the node
    mu.prop!.__storageSlot = index;
  }
  self.root.updateWorldMatrix(true, false);
  _slotWorld.copy(slots[index]);
  self.root.localToWorld(_slotWorld);
  const target = mu.visual as { setPosition?: (value: Vector3) => void } | null | undefined;
  target?.setPosition?.(_slotWorld);
  const at: [number, number, number] = [_slotWorld.x, _slotWorld.y, _slotWorld.z];
  // Headless (FastForward): the visual is created later at the component node
  // unless this pose cache says otherwise (des-runner materialisation).
  (mu as StoredMU).restoredPosition = at;
  // The upstream transit tween ends exactly now and is still written once more
  // (its final value, the conveyor exit) in the next frame — after the direct
  // write above. A zero-length position tween to the slot, registered AFTER it,
  // is written last and wins (newest record; `positionForMu` picks it too).
  // 'ProcessComplete' is only its carrier: Storage's handler does nothing.
  self.in(0, 'ProcessComplete', mu, {
    tween: { kind: 'position', target: mu.visual ?? null, from: at, to: at, muId: mu.id },
  });
}

/** The MU left the Storage: free its location and drop the pose cache. */
function leaveSlot(mu: MU): void {
  if (slotOf(mu) < 0) return;
  delete mu.prop!.__storageSlot;
  delete (mu as StoredMU).restoredPosition;
}

function tryDischarge(self: StorageSelf): void {
  // A reservation batch is tentative until commit wakes this target.
  if (self.reservedLoad > 0) return;
  if (self.local.discharging) {
    self.local.again = true;
    return;
  }
  self.local.discharging = true;
  try {
    do {
      self.local.again = false;
      let mu: MU | null;
      while ((mu = Storage.logic!.retrieve(self) as MU | null)) {
        if (self.transfer(mu) !== 'moved') return;
        leaveSlot(mu);
      }
    } while (self.local.again);
  } finally {
    self.local.discharging = false;
    if (self.mus.length === 0) self.setState('Empty');
  }
}

export const Storage: MaterialFlowDefinition<StorageSelf> = defineMaterialFlow<StorageSelf>({
  type: 'Storage',
  kind: 'storage',
  authorable: true,   // addable in the asset editor (schema-complete)
  models: ['*Storage*'],
  schema: {
    /** Name shown in statistics, badges and tooltips (empty = placement name). */
    Name: { type: 'string', default: '' },
    MaxCapacity: { type: 'number', integer: true, default: 10, min: 1 },
    Strategy: { type: 'enum', enumMap: { FIFO: 'FIFO', LIFO: 'LIFO', Priority: 'Priority' }, default: 'FIFO' },
    // false: releases as soon as the successor can accept (plan-2006 E8);
    // true: minimum dwell time AutoReleaseDelay per MU.
    AutoRelease: { type: 'boolean', default: false },
    AutoReleaseDelay: { type: 'number', unit: 's', default: 0, min: 0 },
    // Storage locations — 0 columns keeps the MUs at the Storage node.
    SlotColumns: { type: 'number', default: 0, integer: true, min: 0, max: 4096 },
    SlotLevels: { type: 'number', default: 1, integer: true, min: 1, max: 4096 },
    SlotSides: { type: 'number', default: 1, integer: true, min: 1, max: 2 },
    SlotPitchX: { type: 'number', default: 1000, unit: 'mm' },
    SlotPitchY: { type: 'number', default: 800, unit: 'mm' },
    SlotSideSpacing: { type: 'number', default: 0, unit: 'mm' },
    SlotOriginX: { type: 'number', default: 0, unit: 'mm' },
    SlotOriginY: { type: 'number', default: 0, unit: 'mm' },
    SlotOriginZ: { type: 'number', default: 0, unit: 'mm' },
  },

  setup(self: StorageSelf): void {
    self.local.discharging = false;
    self.local.again = false;
    const s = str(self, 'Strategy', 'FIFO');
    self.local.strategy = (s === 'LIFO' || s === 'Priority') ? s : 'FIFO';
    self.local.autoRelease = bool(self, 'AutoRelease', false);
    self.local.autoReleaseDelay = num(self, 'AutoReleaseDelay', 0);
    self.local.slots = buildSlots(self);
  },

  // ── GETEILT: retrieval strategy (mode-agnostic decision) ──
  logic: {
    /** Pick the next MU to leave per the configured strategy. */
    retrieve(self: StorageSelf): MU | null {
      let best: MU | null = null;
      const mus = self.mus;
      for (let i = 0; i < mus.length; i++) {
        const mu = mus[i];
        if (mu.isBlocked || mu.inTransfer ||
          ((mu.prop?.__storageReleaseAt as number) ?? 0) > self.now) continue;
        if (!best || self.local.strategy === 'LIFO' ||
          (self.local.strategy === 'Priority' &&
            ((mu.prop?.priority as number) ?? 0) > ((best.prop?.priority as number) ?? 0))) best = mu;
        if (self.local.strategy === 'FIFO') break;
      }
      return best;
    },
  },

  // ── ADAPTER continuous: INERT (Storage is DES-only) ──
  continuous: {},

  // ── ADAPTER des: buffer on accept, release on downstream-ready / auto ──
  des: {
    onAccept(self: StorageSelf, mu: MU): boolean {
      const delay = self.local.autoRelease ? Math.max(0, self.local.autoReleaseDelay) : 0;
      mu.prop!.__storageReleaseAt = self.now + delay;
      self.setState('Working');
      if (self.local.autoRelease) {
        self.in(delay, 'AutoRelease', mu);
      }
      tryDischarge(self);
      // Only an MU that stays is set down at a location; one the successor took
      // at once never flashes onto the rack.
      if (!mu.inTransfer && self.mus.includes(mu)) placeInSlot(self, mu);
      return true;
    },
    // Carrier of the zero-length set-down tween (placeInSlot); nothing to do when it fires.
    onProcessComplete(_self: StorageSelf, _mu: MU): void {},
    onAutoRelease(self: StorageSelf, _mu: MU): void {
      tryDischarge(self);
    },
    onDownstreamReady(self: StorageSelf): void {
      tryDischarge(self);
    },
  },
});

export default Storage;
