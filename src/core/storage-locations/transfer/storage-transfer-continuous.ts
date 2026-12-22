// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getComponentInstances } from '../../engine/rv-component-instances';
import { RVSensor } from '../../engine/rv-sensor';
import type { RVMovingUnit, InstancedMovingUnit } from '../../engine/rv-mu';
import type { MaterialFlowSelf } from '../../material-flow/material-flow-self';
import type { RVStorageLocations } from '../rv-storage-locations';
import type { StorageMu } from '../rv-storage-model';
import {
  createHandshakeState, handshakeOutputs, reset as resetHandshake, stepHandshake, HANDSHAKE_FAULT,
  type HandshakeBooking, type HandshakeKind, type HandshakeInputs, type HandshakeOutputs,
} from './storage-transfer-handshake';
import { bindTransferSignals, type TransferSignals, type TransferFeedback } from './storage-transfer-signals';
import { resolveTransferStorage, transferReference, transferGroup, transferBookingResult, claimTransferGroup, transferProblem, clearTransferProblem, transferPlaceFacts } from './storage-transfer-booking';

type LiveMU = (RVMovingUnit | InstancedMovingUnit) & { readonly generation?: number };
type ContinuousSelf = MaterialFlowSelf<{ continuous?: ContinuousStorageTransfer }>;
interface ContinuousHost {
  readonly simulationKernel?: { readonly mode: 'continuous' | 'des' } | null;
  readonly transportManager?: { muById(id: number): LiveMU | null } | null;
}

// Adapter lifetimes only, never another behavior registration path. DES setup
// yields the same node's slots BEFORE binding its writer, ahead of mode-changed.
const continuousTransfers = new WeakMap<Object3D, ContinuousStorageTransfer>();
export function suspendContinuousTransfer(root: Object3D): void {
  continuousTransfers.get(root)?.suspend();
}

/** The feature owns lifecycle events once, including while a component is absent. */
export function refreshContinuousTransfer(root: Object3D, reset: boolean): void {
  continuousTransfers.get(root)?.refresh(reset);
}

export function retryContinuousTransferGroup(root: Object3D, model: RVStorageLocations['model'], group: number): void {
  continuousTransfers.get(root)?.retryGroup(model, group);
}

function sensor(self: MaterialFlowSelf<any>, field: string): RVSensor | null {
  if (self.root.userData.realvirtual?.StorageTransfer?.[field] == null) return null;
  const node = transferReference(self, field);
  const value = getComponentInstances(node).find(c => c instanceof RVSensor);
  if (!(value instanceof RVSensor)) throw new Error(`StorageTransfer${field}ComponentMissing`);
  return value;
}

const kinds: readonly HandshakeKind[] = ['take', 'store', 'retrieve', 'drop'];
const requestKeys = ['takeRequest', 'storeRequest', 'retrieveRequest', 'dropRequest'] as const satisfies readonly (keyof HandshakeInputs)[];
const failed = () => ({ ok: false, fault: HANDSHAKE_FAULT.BOOKING_FAILED }) as const;

/** Data-only continuous adapter. No pose, transport, grip or MU ownership writes.
 * Signals 1/2/4/6/7; plugins 2/4/9; node-identity 1/4/5/9/10/13;
 * component-model 1/3/4/10; tier-boundary 5/7.
 */
export class ContinuousStorageTransfer {
  private readonly host: ContinuousHost;
  private storage!: RVStorageLocations;
  private group = 0;
  private infeed: RVSensor | null = null;
  private outfeed: RVSensor | null = null;
  private signals?: TransferSignals;
  private offStock?: () => void;
  private offGroup?: () => void;
  private boundModel?: RVStorageLocations['model'];
  private handshake = createHandshakeState();
  private carry: StorageMu | null = null;
  private dirty = true;
  private occupied = false;
  private outfeedFree = true;
  private reported: LiveMU | null = null;
  private disposed = false;
  private resetFailed = false;
  private waitingModel?: RVStorageLocations['model'];
  private readonly placeFacts = (slot: number) => transferPlaceFacts(this.storage, this.group, slot);
  private readonly feedback: TransferFeedback = {
    takeAck: false, storeAck: false, retrieveAck: false, dropAck: false, fault: 0,
    infeedOccupied: false, outfeedFree: true, stock: 0, infeedMu: -1, carryMu: -1,
  };
  private readonly book: HandshakeBooking;

  constructor(private readonly self: MaterialFlowSelf<any>) {
    this.host = self.viewer as unknown as ContinuousHost;
    this.book = {
      take: () => {
        // Capture exactly the MU reported at Take, including generation. A
        // later sensor arrival must never replace this carried identity (R2-5).
        const mu = this.infeed?.occupiedMU as LiveMU | null;
        if (!mu || mu.markedForRemoval) return failed();
        this.carry = { id: mu.id, gen: mu.generation ?? 0 };
        return { ok: true };
      },
      occupy: (slot, reservation) => {
        if (!this.liveCarry()) return failed();
        const result = transferBookingResult(this.storage.model.occupy(slot, this.carry!, reservation));
        if (result.ok) this.carry = null;
        return result;
      },
      vacate: (slot, reservation) => {
        const ref = this.storage.model.vacate(slot, reservation);
        if (typeof ref === 'string') return transferBookingResult(ref);
        this.carry = { ...ref };
        return { ok: true };
      },
      drop: () => {
        // Releasing here is bookkeeping only. The gripper places the physical
        // part; OutfeedFree continues to mirror the referenced sensor.
        this.carry = null;
        return { ok: true };
      },
    };
    continuousTransfers.set(self.root, this);
    try { this.reset(); } catch (error) { this.dispose(); throw error; }
  }

  refresh(reset: boolean): void {
    if (!this.present() || !this.isContinuous()) this.suspend();
    else {
      // Resolve first: the previous component may already have been disposed.
      let storage: RVStorageLocations;
      try { storage = resolveTransferStorage(this.self); }
      catch (error) {
        this.suspend();
        this.resetFailed = true;
        transferProblem(this.self, 'configuration', String(error));
        return;
      }
      if (reset || !this.signals || storage !== this.storage || storage.model !== this.boundModel) this.reset();
    }
  }

  retryGroup(model: RVStorageLocations['model'], group: number): void {
    if (this.resetFailed && this.waitingModel === model && this.group === group) this.refresh(false);
  }

  private present(): boolean { return this.self.root.userData.realvirtual?.StorageTransfer != null; }
  private isContinuous(): boolean { return this.host.simulationKernel?.mode !== 'des'; }
  private liveCarry(): LiveMU | null {
    if (!this.carry) return null;
    // Engine ids are monotonic and never reused: continuous generation is 0.
    // Resolve by identity again so instanced -> clone promotion keeps grip state.
    const mu = this.host.transportManager?.muById(this.carry.id);
    return mu && (mu.generation ?? 0) === this.carry.gen ? mu : null;
  }
  private sample(): boolean {
    const occupied = this.infeed?.occupied ?? false;
    const free = !(this.outfeed?.occupied ?? false);
    const reported = (this.infeed?.occupiedMU ?? null) as LiveMU | null;
    const changed = occupied !== this.occupied || free !== this.outfeedFree || reported !== this.reported;
    this.occupied = occupied; this.outfeedFree = free; this.reported = reported;
    return changed;
  }
  private publish(outputs: HandshakeOutputs): void {
    Object.assign(this.feedback, outputs);
    this.feedback.infeedOccupied = this.occupied;
    this.feedback.outfeedFree = this.outfeedFree;
    this.feedback.stock = this.storage.model.stock(this.group);
    this.feedback.infeedMu = this.reported?.id ?? -1;
    this.feedback.carryMu = this.carry?.id ?? -1;
    this.signals?.publish(this.feedback);
  }

  reset(): void {
    this.suspend();
    if (this.disposed || !this.present() || !this.isContinuous()) return;
    // Configuration failures are latched until refresh/start or claim release.
    this.resetFailed = true;
    try {
      this.storage = resolveTransferStorage(this.self);
      this.group = transferGroup(this.self);
      const offGroup = claimTransferGroup(this.self, this.storage, this.group);
      if (!offGroup) { this.waitingModel = this.storage.model; return; }
      this.offGroup = offGroup;
      this.infeed = sensor(this.self, 'InfeedSensor');
      this.outfeed = sensor(this.self, 'OutfeedSensor');
      this.signals = bindTransferSignals(this.self, () => { this.dirty = true; });
      this.handshake = resetHandshake(createHandshakeState(), this.signals.read());
      this.boundModel = this.storage.model;
      this.offStock = this.boundModel.onStockChanged(() => { this.dirty = true; });
    } catch (error) {
      this.suspend();
      transferProblem(this.self, 'configuration', String(error));
      return;
    }
    this.sample();
    this.resetFailed = false;
    this.dirty = true;
    this.publish(handshakeOutputs(this.handshake)); // Replay every feedback level after reset.
  }

  tick(): void {
    if (this.disposed || this.resetFailed) return;
    if (!this.present()) { this.suspend(); return; }
    if (!this.signals) return;
    if (this.sample()) this.dirty = true;
    if (!this.dirty) return; // Stable fixed updates allocate nothing.
    this.dirty = false;
    const inputs = this.signals.read();
    const mu = this.liveCarry();
    const result = stepHandshake(this.handshake, inputs, {
      infeedOccupied: this.occupied, outfeedFree: this.outfeedFree, carryPresent: this.carry !== null,
      carryStillGripped: mu != null && 'heldBy' in mu && mu.heldBy != null,
      placeFacts: this.placeFacts,
    }, this.book);
    this.handshake = result.state;
    this.publish(result.outputs);
    // The pure handshake evaluates one new request per sample, with fresh facts.
    for (let i = 0; i < kinds.length; i++) {
      if (inputs[requestKeys[i]] && this.handshake[kinds[i]].phase === 'idle') { this.dirty = true; break; }
    }
  }

  suspend(): void {
    this.waitingModel = undefined;
    this.offStock?.(); this.offStock = undefined;
    this.offGroup?.(); this.offGroup = undefined;
    this.boundModel = undefined;
    this.signals?.dispose(); this.signals = undefined;
    this.carry = null;
    this.reported = null;
    this.infeed = null; this.outfeed = null;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTransferProblem(this.self);
    this.suspend();
    if (continuousTransfers.get(this.self.root) === this) continuousTransfers.delete(this.self.root);
  }
}

export function setupContinuousTransfer(self: ContinuousSelf): void {
  self.local.continuous = new ContinuousStorageTransfer(self);
}
export function resetContinuousTransfer(self: ContinuousSelf): void { self.local.continuous?.reset(); }
export const storageTransferContinuous = {
  setup: setupContinuousTransfer,
  fixedUpdate(self: ContinuousSelf): void { self.local.continuous?.tick(); },
  teardown(self: ContinuousSelf): void { self.local.continuous?.dispose(); self.local.continuous = undefined; },
};
