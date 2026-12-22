// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MaterialFlowSelf } from '../../material-flow/material-flow-self';
import { getSignalSlotFields, resolveComponentRefs } from '../../engine/rv-component-registry';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import type { SignalStore, SignalWriter } from '../../engine/rv-signal-store';
import type { SignalReapplyRegistry } from '../../engine/rv-signal-reapply-registry';
import { wireBoolSignal, wireNumberSignal } from '../../engine/rv-signal-wiring';
import { slotDeclare, slotRead, slotReadBool, slotUndeclare, slotWrite } from '../../engine/rv-slot-io';
import { fieldReferenceContext, referenceContextOf, rememberReferenceContext } from '../../engine/rv-reference-context';
import type { HandshakeInputs, HandshakeOutputs } from './storage-transfer-handshake';

export interface TransferFeedback extends HandshakeOutputs {
  infeedOccupied: boolean;
  outfeedFree: boolean;
  stock: number;
  infeedMu: number;
  carryMu: number;
}

export interface TransferSignals {
  read(): HandshakeInputs;
  publish(feedback: TransferFeedback): void;
  dispose(): void;
}

/** Signals 1/2/4/6/7: schema slots, one component writer, registered input replay. */
export function bindTransferSignals(self: MaterialFlowSelf<any>, changed: () => void, stockOnly = false): TransferSignals {
  const host = self.viewer as {
    registry: NodeRegistry;
    signalStore: SignalStore;
    signalReapply?: SignalReapplyRegistry;
  };
  const { registry, signalStore: store } = host;
  if (!registry || !store) throw new Error('StorageTransferSignalHostRequired');
  let writer: SignalWriter | undefined = store.createWriter(`component:StorageTransfer:${registry.getAddressForNode(self.root) ?? self.root.uuid}`, 'component');
  const paths = new Map<string, string>();
  const off: (() => void)[] = [];
  let ready = false;
  let last: TransferFeedback | undefined;
  const authored = self.root.userData.realvirtual?.StorageTransfer ?? {};
  const slots = getSignalSlotFields('StorageTransfer').filter(slot => !stockOnly || slot.field === 'SignalStock');
  // Material-flow props omit reference objects. Use the component resolver with
  // the root as referrer, retaining the document that authored each slot value.
  const bindings: Record<string, unknown> = { node: self.root };
  for (const slot of slots) {
    const raw = authored[slot.field];
    if (raw == null) continue;
    if (typeof raw !== 'object') throw new Error(`StorageTransferSignalReferenceRequired:${slot.field}`);
    bindings[slot.field] = { ...raw, type: 'ComponentReference', componentType: slot.signal };
    rememberReferenceContext(self.root, bindings[slot.field],
      fieldReferenceContext(self.root, 'StorageTransfer', slot.field) ?? referenceContextOf(self.root, raw));
  }
  resolveComponentRefs(bindings, registry);
  for (const slot of slots) {
    const path = bindings[slot.field];
    if (typeof path === 'string' && path.length) paths.set(slot.field, path);
    else if (authored[slot.field] != null) throw new Error(`StorageTransferSignalUnresolved:${slot.field}`);
  }
  const bool = (field: string) => slotReadBool(store, self.root, field, paths.get(field) ?? null, false);
  const number = (field: string) => slotRead(store, self.root, field, paths.get(field) ?? null, 0);
  const publish = (feedback: TransferFeedback): void => {
    if (!ready || !writer) return;
    last = feedback;
    const values = {
      SignalTakeAck: feedback.takeAck, SignalStoreAck: feedback.storeAck,
      SignalRetrieveAck: feedback.retrieveAck, SignalDropAck: feedback.dropAck,
      SignalFault: feedback.fault, SignalInfeedOccupied: feedback.infeedOccupied,
      SignalOutfeedFree: feedback.outfeedFree, SignalStock: feedback.stock,
      SignalInfeedMu: feedback.infeedMu, SignalCarryMu: feedback.carryMu,
    };
    for (const [field, v] of Object.entries(values)) {
      if (stockOnly && field !== 'SignalStock') continue;
      slotWrite(self.root, field, paths.get(field) ?? null, v, writer);
    }
  };
  for (const slot of slots) {
    if (slot.direction === 'plcInput') {
      slotDeclare(self.root, slot.field, 'feedback', {
        initial: slot.field === 'SignalInfeedMu' || slot.field === 'SignalCarryMu' ? -1
          : slot.signal.endsWith('Bool') ? false : 0,
      });
      continue;
    }
    const wire = slot.signal.endsWith('Bool') ? wireBoolSignal : wireNumberSignal;
    off.push(wire(store, paths.get(slot.field), () => {
      if (ready) changed();
    }, undefined, host.signalReapply, { instance: self.root, field: slot.field, unbound: 0 }).unsubscribe);
  }
  // A reconnect re-applies this owner's feedback once, without broadcasting the store.
  if (host.signalReapply) off.push(host.signalReapply.register(writer.writerId, ctx => {
    if (ctx.replay && last) publish(last);
  }));
  ready = true;
  return {
    read: () => ({
      takeRequest: bool('SignalTakeRequest'), storeRequest: bool('SignalStoreRequest'),
      retrieveRequest: bool('SignalRetrieveRequest'), dropRequest: bool('SignalDropRequest'),
      storeSlot: number('SignalStoreSlot'), retrieveSlot: number('SignalRetrieveSlot'),
      storeReservation: number('SignalStoreReservation'), retrieveReservation: number('SignalRetrieveReservation'),
    }),
    publish,
    dispose() {
      if (!ready) return;
      ready = false;
      for (const release of off.splice(0)) release();
      for (const slot of slots) slotUndeclare(self.root, slot.field);
      paths.clear();
      last = undefined;
      writer = undefined;
    },
  };
}
