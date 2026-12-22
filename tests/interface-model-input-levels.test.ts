// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A model PLC input that never changes after load (a sensor that stays free) must still be the
 * model's: a reload or reconnect must not take the remote's old value over from its snapshot, and
 * the write reconciliation must carry the model value.
 */
import { describe, expect, it } from 'vitest';
import { BaseIndustrialInterface, type SignalDescriptor, type SignalValue } from '../src/interfaces/base-industrial-interface';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';

class TestInterface extends BaseIndustrialInterface {
  readonly id = 'model-input-levels-test';
  readonly protocolName = 'test';
  readonly sent: Record<string, SignalValue>[] = [];
  descriptors: SignalDescriptor[] = [
    { name: 'SensorOccupied', direction: 'input', type: 'bool', initialValue: false },
    { name: 'IfaceOnly', direction: 'input', type: 'bool', initialValue: false },
    { name: 'Lamp', direction: 'output', type: 'bool', initialValue: false },
  ];
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.descriptors; }
  protected sendSignals(signals: Record<string, SignalValue>): void { this.sent.push(signals); }
  incoming(signals: Record<string, SignalValue>): void { this.bufferIncoming(signals); }
  levels(): Map<string, SignalValue> { return this.collectOutgoingLevels(); }
}

async function fixture(modelValue: boolean) {
  const store = new SignalStore();
  // The model's own signal node; the sensor that writes it never changes after load.
  store.register('SensorOccupied', 'Cell/Signals/SensorOccupied', modelValue, 'PLCInputBool');
  const iface = new TestInterface();
  const viewer = { signalStore: store, emit: () => {}, setConnectionState: () => {},
    signalBindingManager: { feedbackEvaluationVersion: 0, feedbackReconcileReady: true, feedbackLiveVersion: 0,
      collectFeedbackLevels: () => {} },
  } as unknown as RVViewer;
  iface.onModelLoaded({} as LoadResult, viewer);
  await iface.connect({} as InterfaceSettings);
  viewer.signalBindingManager!.feedbackEvaluationVersion++;
  return { store, iface };
}

describe('model PLC input levels', () => {
  it.each([false, true])('keeps the model value %s against the old value in the first snapshot and sends it', async (modelValue) => {
    const { store, iface } = await fixture(modelValue);
    try {
      // The remote still holds what a page that no longer exists wrote.
      iface.incoming({ SensorOccupied: !modelValue, Lamp: true });
      iface.onFixedUpdatePre(0.02);
      iface.onFixedUpdatePost(0.02);

      expect(store.get('SensorOccupied')).toBe(modelValue);
      expect(store.get('Lamp')).toBe(true);
      expect(iface.sent.some((batch) => batch.SensorOccupied === modelValue)).toBe(true);
      expect(iface.sent.some((batch) => batch.SensorOccupied === !modelValue)).toBe(false);
    } finally { iface.dispose(); }
  });

  it('knows the level of an unchanged model input, not of an interface-only symbol', async () => {
    const { store, iface } = await fixture(true);
    try {
      expect(store.getPath('IfaceOnly')).toBe('__iface__/IfaceOnly');
      expect([...iface.levels()]).toEqual([['SensorOccupied', true]]);
    } finally { iface.dispose(); }
  });

  it('an interface-only symbol still takes the remote value', async () => {
    const { store, iface } = await fixture(false);
    try {
      iface.incoming({ IfaceOnly: true });
      iface.onFixedUpdatePre(0.02);
      expect(store.get('IfaceOnly')).toBe(true);
    } finally { iface.dispose(); }
  });

  it('seeds once: after a rename the remote value for the new name wins (plan-590)', async () => {
    const { store, iface } = await fixture(true);
    try {
      // Seeded at the connect: the stale snapshot value does not win.
      iface.incoming({ SensorOccupied: false });
      iface.onFixedUpdatePre(0.02);
      expect(store.get('SensorOccupied')).toBe(true);

      // The rename: the gateway renames first, its catalog change arrives while the rename is open.
      store.beginRename('SensorOccupied', 'SensorFree');
      store.renameSignal('SensorOccupied', 'SensorFree');
      iface.descriptors = iface.descriptors.map((d) => (d.name === 'SensorOccupied' ? { ...d, name: 'SensorFree' } : d));
      await iface.rediscover();
      store.endRename('SensorOccupied', 'SensorFree');
      expect(store.get('SensorFree')).toBe(true);

      // The deferred re-discovery did not seed again: the incoming value lands on the model.
      iface.incoming({ SensorFree: false });
      iface.onFixedUpdatePre(0.02);
      expect(store.get('SensorFree')).toBe(false);
    } finally { iface.dispose(); }
  });

  it('follows a later change of the model input', async () => {
    const { store, iface } = await fixture(false);
    try {
      iface.onFixedUpdatePost(0.02);
      store.set('SensorOccupied', true);
      iface.onFixedUpdatePost(0.02);
      expect(iface.levels().get('SensorOccupied')).toBe(true);
      expect(iface.sent.at(-1)).toEqual({ SensorOccupied: true });
    } finally { iface.dispose(); }
  });
});
