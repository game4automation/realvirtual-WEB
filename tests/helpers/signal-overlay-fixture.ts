// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Object3D, Scene } from 'three';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import type { SignalOverlay } from '../../src/core/engine/rv-signal-overlay';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { registerSignal } from '../../src/core/engine/rv-signal-construction';
import { SignalBindingManager } from '../../src/core/engine/rv-signal-binding-manager';
import { BaseIndustrialInterface, type SignalDescriptor } from '../../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../../src/interfaces/interface-settings-store';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { LoadResult } from '../../src/core/engine/rv-scene-loader';

/** Deliberately generic test transformations: no private feature dependency. */
export function invertedOverlay(): SignalOverlay {
  return { transform: raw => typeof raw === 'boolean' ? !raw : -raw, nextTransition: () => Infinity };
}

export function constantOverlay(value: boolean | number): SignalOverlay {
  return { transform: () => value, nextTransition: () => Infinity };
}

/** A one-shot time transition, used to exercise core clock/lifecycle plumbing. */
export function timedOverlay(at: number): SignalOverlay {
  let due = at;
  let output = false;
  return {
    transform: (_raw, time) => { if (time >= due) { output = true; due = Infinity; } return output; },
    nextTransition: () => due,
    rebaseTime: (from, to) => { if (due !== Infinity) due += to - from; },
  };
}

export function bindingWorld() {
  const scene = new Scene();
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const manager = new SignalBindingManager(store, registry);
  function signal(name: string, type = 'PLCOutputBool', value: boolean | number = false): Object3D {
    const node = new Object3D(); node.name = name; scene.add(node);
    const data = { Name: name, Status: { Value: value } };
    node.userData.realvirtual = { [type]: data };
    registry.registerNode(name, node);
    registerSignal(node, type, data, name, store, registry);
    return node;
  }
  function bind(node: Object3D, source: string, direction: 'plcOutput' | 'plcInput' = 'plcOutput') {
    manager.bind(node.name, node, {
      kind: 'mapped-signal', componentPath: '.', slot: 'Value', signal: source,
      interfaceId: 'overlay-test', direction, enabled: true,
    });
  }
  return { scene, store, registry, manager, signal, bind };
}

export class OverlayTestInterface extends BaseIndustrialInterface {
  readonly id = 'overlay-test';
  readonly protocolName = 'test';
  readonly sent: Record<string, boolean | number>[] = [];
  descriptors: SignalDescriptor[] = [
    { name: 'In', direction: 'input', type: 'bool', initialValue: false },
    { name: 'Out', direction: 'output', type: 'bool', initialValue: false },
  ];
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.descriptors; }
  protected sendSignals(signals: Record<string, boolean | number>): void { this.sent.push({ ...signals }); }
  incoming(signals: Record<string, boolean | number>): void { this.bufferIncoming(signals); }
  resync(): void { this.reconcileOutgoing('manual'); }
  finishSync(): void { this.completeInitialSync(); }
}

export async function connectOverlayInterface(world: ReturnType<typeof bindingWorld>) {
  const iface = new OverlayTestInterface();
  const viewer = { signalStore: world.store, signalBindingManager: world.manager,
    emit: () => {}, setConnectionState: () => {} } as unknown as RVViewer;
  iface.onModelLoaded({} as LoadResult, viewer);
  await iface.connect({ autoConnect: false } as InterfaceSettings);
  return iface;
}
