// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { defineMaterialFlow } from '../../material-flow/define-material-flow';
import { Vector3 } from 'three';
import type { JsonValue, MaterialFlowSelf, MU } from '../../material-flow/material-flow-self';
import { loadSchemaFromSpec } from '../../engine/rv-component-registry';
import type { RVStorageLocations } from '../rv-storage-locations';
import type { StorageMu } from '../rv-storage-model';
import { resolveTransferStorage as resolveStorage, transferGroup, transferBookingResult as bookingResult, claimTransferGroup, transferProblem, clearTransferProblem, transferPlaceFacts } from './storage-transfer-booking';
import { storageTransferContinuous, resetContinuousTransfer, suspendContinuousTransfer, type ContinuousStorageTransfer } from './storage-transfer-continuous';
import {
  createHandshakeState, handshakeOutputs, reset as resetHandshake, stepHandshake, HANDSHAKE_FAULT,
  type HandshakeState, type HandshakeBookingResult, type HandshakeKind,
} from './storage-transfer-handshake';
import { bindTransferSignals, type TransferSignals } from './storage-transfer-signals';
import { validateTransferSnapshot } from './storage-transfer-snapshot';
import { createTimedTransfer, type TimedTransferController, type TimedTransferSnapshot } from './storage-transfer-timed-runtime';

interface TransferState {
  handshake: HandshakeState;
  infeed: StorageMu | null;
  carry: StorageMu | null;
  outfeed: StorageMu | null;
}
interface TransferLocal {
  continuous?: ContinuousStorageTransfer;
  storage?: RVStorageLocations;
  group: number;
  signals?: TransferSignals;
  queued: boolean;
  disposedHook: boolean;
  offStock?: () => void;
  offGroup?: () => void;
  timed?: TimedTransferController;
}
type TransferSelf = MaterialFlowSelf<TransferLocal>;
type PositionedMU = MU & { restoredPosition?: [number, number, number] };
const STATE = '__storageTransfer';
const KINDS: readonly HandshakeKind[] = ['take', 'store', 'retrieve', 'drop'];

function state(self: TransferSelf): TransferState {
  if (!self.prop[STATE]) throw new Error('StorageTransferNotInitialized');
  return self.prop[STATE] as unknown as TransferState;
}

/** Invalid/inert transfers still need a positive adapter capacity. Setup reports why. */
function capacity(self: TransferSelf): number {
  if (self.prop[STATE] && !self.local.signals) return 1; // Keep the setup diagnostic for an inert instance.
  try { return resolveStorage(self).slotsOfGroup(transferGroup(self)).length + 3; }
  catch (error) {
    transferProblem(self, 'configuration', String(error));
    return 1;
  }
}

function refOf(mu: MU): StorageMu { return { id: mu.id, gen: mu.generation ?? 0 }; }
function held(self: TransferSelf, ref: StorageMu | null): PositionedMU | undefined {
  return ref ? self.mus.find(mu => mu.id === ref.id && (mu.generation ?? 0) === ref.gen) : undefined;
}

function publish(self: TransferSelf): void {
  if (!self.local.signals) return;
  const s = state(self);
  self.local.signals.publish({
    ...handshakeOutputs(s.handshake), infeedOccupied: s.infeed !== null,
    outfeedFree: s.outfeed === null, stock: self.local.storage!.model.stock(self.local.group),
    infeedMu: s.infeed?.id ?? -1, carryMu: s.carry?.id ?? -1,
  });
}

function queueStep(self: TransferSelf): void {
  if (!self.local.signals || self.local.queued) return;
  self.local.queued = true;
  self.in(0, 'ProcessComplete');
}

function discharge(self: TransferSelf): void {
  const s = state(self);
  const mu = held(self, s.outfeed);
  // The storage adapter may have retried its blocked outfeed before this hook.
  if (s.outfeed && !mu) s.outfeed = null;
  if (!mu || mu.inTransfer) return;
  // Clear before transfer: releasing can synchronously wake upstream and re-enter.
  const ref = s.outfeed;
  s.outfeed = null;
  if (self.transfer(mu) !== 'moved') s.outfeed = ref;
}

function setDown(self: TransferSelf, mu: PositionedMU, world: Vector3): void {
  const to: [number, number, number] = [world.x, world.y, world.z];
  (mu.visual as { setPosition?: (v: Vector3) => void } | null)?.setPosition?.(world);
  mu.restoredPosition = to;
  // Last tween at this timestamp wins over an upstream transit ending at accept.
  self.in(0, 'ProcessComplete', mu, {
    tween: { kind: 'position', target: mu.visual ?? null, muId: mu.id, from: to, to },
  });
}

function step(self: TransferSelf): void {
  const s = state(self), storage = self.local.storage!, model = storage.model;
  const inputs = self.local.signals!.read();
  let stored: PositionedMU | undefined;
  let dropped: PositionedMU | undefined;
  const failed = (): HandshakeBookingResult => ({ ok: false, fault: HANDSHAKE_FAULT.BOOKING_FAILED });
  const result = stepHandshake(s.handshake, inputs, {
    infeedOccupied: s.infeed !== null, outfeedFree: s.outfeed === null,
    carryPresent: s.carry !== null, carryStillGripped: false,
    placeFacts: slot => transferPlaceFacts(storage, self.local.group, slot),
  }, {
    take() {
      if (!held(self, s.infeed)) return failed();
      s.carry = s.infeed; s.infeed = null;
      return { ok: true };
    },
    occupy(slot, reservation) {
      const mu = held(self, s.carry);
      if (!mu || !storage.worldOf(slot)) return failed();
      const booked = bookingResult(model.occupy(slot, s.carry!, reservation));
      if (booked.ok) { stored = mu; s.carry = null; }
      return booked;
    },
    vacate(slot, reservation) {
      const place = model.describe(slot);
      if (typeof place === 'string') return bookingResult(place);
      if (!held(self, place.mu)) return failed();
      const ref = model.vacate(slot, reservation);
      if (typeof ref === 'string') return bookingResult(ref);
      s.carry = { ...ref }; // vacate's MU ref is borrowed from the place model.
      delete held(self, s.carry)!.restoredPosition;
      return { ok: true };
    },
    drop() {
      const mu = held(self, s.carry);
      if (!mu) return failed();
      dropped = mu;
      s.outfeed = s.carry; s.carry = null;
      return { ok: true };
    },
  });
  s.handshake = result.state;
  for (const effect of result.effects) {
    if (effect.kind !== 'store' || !stored) continue;
    setDown(self, stored, storage.worldOf(effect.slot)!);
  }
  // Changing this phase in the scheduled hook wakes upstream when Take freed
  // the infeed, even though the MU is still held in this component's capacity.
  self.setState(s.infeed ? 'InfeedOccupied' : 'InfeedFree');
  discharge(self);
  if (dropped && held(self, s.outfeed) === dropped) {
    setDown(self, dropped, self.root.getWorldPosition(new Vector3()));
  }
  publish(self);
  if (KINDS.some(kind => inputs[`${kind}Request`] && s.handshake[kind].phase === 'idle')) queueStep(self);
}

function reset(self: TransferSelf): void {
  if (self.mode !== 'des') { suspendContinuousTransfer(self.root); return; }
  if (!self.local.signals) return;
  if (self.local.timed) return; // DES setup owns the Timed run lifetime.
  const handshake = resetHandshake(createHandshakeState(), self.local.signals!.read());
  self.prop[STATE] = { handshake, infeed: null, carry: null, outfeed: null } as unknown as JsonValue;
  self.local.offStock?.();
  self.local.offStock = self.local.storage!.model.onStockChanged(() => publish(self));
  self.local.queued = false;
  self.setState('InfeedFree');
  // Force a write of every feedback level, even if SignalStore saw that value before reset.
  publish(self);
}

function release(self: TransferSelf): void {
  self.local.offStock?.();
  self.local.offStock = undefined;
  self.local.timed?.dispose(); self.local.timed = undefined;
  self.local.offGroup?.(); self.local.offGroup = undefined;
  self.local.storage = undefined;
  self.local.signals?.dispose();
  self.local.signals = undefined;
  self.local.queued = false;
}

/** Registered only when storage.body is imported; never part of the eager behaviours glob.
 * defineMaterialFlow registers the DES definition as a module side effect. That
 * code/type registration intentionally survives feature deactivation (like other
 * material-flow definitions); the feature releases live continuous bindings and
 * run preparations. There is no per-definition unregister seam in the registry.
 */
export const StorageTransfer = defineMaterialFlow<TransferSelf>({
  type: 'StorageTransfer',
  kind: 'storage',
  models: [],
  authorable: true,
  description: 'Transfer point between a material-flow line and a storage place group.',
  schema: loadSchemaFromSpec('StorageTransfer'),
  capacity,
  local: () => ({ group: 0, queued: false, disposedHook: false }),
  setup(self) {
    if (self.mode !== 'des') return;
    suspendContinuousTransfer(self.root);
    release(self);
    self.prop[STATE] = { handshake: createHandshakeState(), infeed: null, carry: null, outfeed: null } as unknown as JsonValue;
    if (!self.local.disposedHook) {
      self.local.disposedHook = true;
      self.onDispose(() => { release(self); clearTransferProblem(self); });
    }
    clearTransferProblem(self);
    try {
      const storage = resolveStorage(self);
      self.local.group = transferGroup(self);
      const offGroup = claimTransferGroup(self, storage, self.local.group);
      if (!offGroup) return;
      self.local.offGroup = offGroup;
      self.local.storage = storage;
      if (self.prop.Mode !== 'External') {
        self.local.timed = createTimedTransfer(self, {
          storage, group: self.local.group, state: () => state(self),
          held: ref => held(self, ref), setDown: (mu, world) => setDown(self, mu, world),
          publish: () => publish(self), queue: () => queueStep(self),
        });
      }
      self.local.signals = bindTransferSignals(self, () => queueStep(self), self.prop.Mode !== 'External');
      if (self.local.timed) {
        self.local.offStock = storage.model.onAvailabilityChanged(() => { publish(self); queueStep(self); });
        self.setState('InfeedFree');
        publish(self);
      }
    } catch (error) {
      release(self);
      transferProblem(self, 'configuration', String(error));
      return;
    }
    reset(self);
  },
  reset,
  // START follows every component RESET and the executor's MU clear. A storage
  // re-created by undo may have registered its reset listener after this bind.
  start(self) { if (self.mode !== 'des') resetContinuousTransfer(self); },
  continuous: storageTransferContinuous,
  des: {
    samplesLiveGeometry: true,
    snapshotDrives: self => self.local.timed?.snapshotDrives() ?? [],
    onSuspend: release,
    // Booking state stays in prop; capture the scheduler guard and visual continuation.
    onSnapshot(self) {
      return { queued: self.local.queued, ...(self.local.timed ? { timed: self.local.timed.snapshot() } : {}) };
    },
    validateSnapshot: validateTransferSnapshot,
    onRestore(self, saved) {
      self.local.queued = (saved as { queued: boolean }).queued;
      self.local.timed?.restore((saved as { timed: TimedTransferSnapshot }).timed);
      // Restore preserves ack/fault/blocked and the queued event. Never reset or book here.
      publish(self);
    },
    onGenerate(self) { self.local.timed?.start(); },
    canAccept(self) { return self.local.timed?.canAccept() ?? (!!self.local.signals && state(self).infeed === null); },
    onAccept(self, mu) {
      if (!self.local.signals) return false;
      if (self.local.timed) return self.local.timed.accept(mu);
      const s = state(self);
      if (s.infeed !== null) return false;
      s.infeed = refOf(mu);
      self.setState('InfeedOccupied');
      publish(self);
      queueStep(self);
      return true;
    },
    onProcessComplete(self, _mu, data) {
      if (!self.local.signals) return;
      // Pose-only events must not consume the pending handshake wake.
      if ((data as { tween?: unknown; timed?: unknown } | undefined)?.tween
        && !(data as { timed?: unknown }).timed) return;
      if (self.local.timed) {
        if (!(data as { timed?: unknown } | undefined)?.timed) self.local.queued = false;
        self.local.timed.process(data);
        return;
      }
      self.local.queued = false;
      step(self);
    },
    onDownstreamReady(self) {
      if (self.local.timed) { self.local.timed.downstream(); return; }
      if (self.local.signals) { discharge(self); publish(self); }
    },
    onSignalChanged(self) { queueStep(self); },
  },
});

export default StorageTransfer;
