// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../src/interfaces/base-industrial-interface';

import { describe, expect, it } from 'vitest';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';

class ReconcileInterface extends BaseIndustrialInterface {
  readonly id = 'reconcile-test';
  readonly protocolName = 'test';
  readonly sent: Record<string, SignalValue>[] = [];
  descriptors: SignalDescriptor[] = [
    { name: 'In', direction: 'input', type: 'bool', initialValue: false },
    { name: 'Out', direction: 'output', type: 'bool', initialValue: false },
  ];
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.descriptors; }
  protected sendSignals(signals: Record<string, SignalValue>): void { this.sent.push(signals); }
  incoming(signals: Record<string, SignalValue>): void { this.bufferIncoming(signals); }
  reconcile(): void { this.reconcileOutgoing('test'); }
  timeout(): void { this.completeInitialSync(); }
  levels(): Map<string, SignalValue> { return this.collectOutgoingLevels(); }
}

async function fixture(levels = new Map<string, SignalValue>(), storeBacked = false) {
  const store = new SignalStore();
  const iface = new ReconcileInterface();
  const events: string[] = [];
  const viewer = { signalStore: store, emit: (event: string) => events.push(event), setConnectionState: () => {},
    signalBindingManager: { feedbackEvaluationVersion: 0, feedbackReconcileReady: true, feedbackLiveVersion: 0, collectFeedbackLevels: (out: Map<string, SignalValue>, backed?: Set<string>) => {
      for (const [name, value] of levels) { out.set(name, value); if (storeBacked) backed?.add(name); }
    } },
  } as unknown as RVViewer;
  iface.onModelLoaded({} as LoadResult, viewer);
  await iface.connect({} as InterfaceSettings);
  viewer.signalBindingManager!.feedbackEvaluationVersion++;
  return { store, iface, events, bindingTick: () => { viewer.signalBindingManager!.feedbackEvaluationVersion++; } };
}

describe('write reconciliation', () => {
  it('N5: reuses the outgoing level map and clears levels that lost authority', async () => {
    const levels = new Map<string, SignalValue>([['In', true]]);
    const { iface } = await fixture(levels);
    try {
      const first = iface.levels();
      expect(first.get('In')).toBe(true);
      levels.clear();
      expect(iface.levels()).toBe(first);
      expect(first.size).toBe(0);
    } finally { iface.dispose(); }
  });
  it('uses a renamed feedback source after rediscovery', async () => {
    const levels = new Map<string, SignalValue>([['In', true]]);
    const { iface, bindingTick } = await fixture(levels); iface.timeout();
    levels.clear(); levels.set('Renamed', 12);
    iface.descriptors = [{ name: 'Renamed', type: 'float', direction: 'input', initialValue: 0 }];
    await iface.rediscover(); bindingTick(); iface.onFixedUpdatePost(0.02);
    expect(iface.sent.at(-1)).toEqual({ Renamed: 12 });
    iface.dispose();
  });
  it('sends unchanged feedback levels, including interface-only names, before synchronized', async () => {
    const { iface, store, events } = await fixture(new Map([['In', true], ['Out', true]]));
    expect(store.getPath('In')).toBe('__iface__/In');
    iface.incoming({ In: false, Out: false });
    iface.onFixedUpdatePre(0.02);
    expect(iface.sent).toEqual([{ In: true }]);
    expect(events).toContain('interface-signals-synced');
    iface.dispose();
  });
  it('protects mapped same-channel feedback on the first snapshot', async () => {
    const { iface, store } = await fixture(new Map([['In', true]]), true);
    store.set('In', true);
    iface.incoming({ In: false });
    iface.onFixedUpdatePre(0.02);
    expect(store.get('In')).toBe(true);
    expect(iface.sent).toEqual([{ In: true }]);
    iface.dispose();
  });
  it('accepts gateway values for inputs without local authority', async () => {
    const { iface, store } = await fixture();
    iface.incoming({ In: true }); iface.onFixedUpdatePre(0.02);
    expect(store.get('In')).toBe(true); expect(iface.sent).toEqual([]);
    iface.dispose();
  });
  it('preserves legacy local changes through the first snapshot and ignores late echoes', async () => {
    const { iface, store } = await fixture();
    store.set('In', true);
    iface.incoming({ In: false }); iface.onFixedUpdatePre(0.02);
    expect(store.get('In')).toBe(true);
    iface.incoming({ In: false }); iface.onFixedUpdatePre(0.02);
    expect(store.get('In')).toBe(true);
    iface.dispose();
  });
  it('sends a newer local value while a different echo is waiting', async () => {
    const { iface, store } = await fixture();
    iface.incoming({ In: false });
    store.set('In', true); iface.onFixedUpdatePost(0.02);
    expect(iface.sent).toEqual([{ In: true }]);
    iface.onFixedUpdatePre(0.02);
    expect(store.get('In')).toBe(true);
    iface.dispose();
  });
  it('reconciles a silent gateway on sync timeout and again after rediscovery', async () => {
    const { iface, bindingTick } = await fixture(new Map([['In', true]]));
    iface.timeout(); expect(iface.sent).toEqual([{ In: true }]);
    await iface.rediscover(); bindingTick(); iface.onFixedUpdatePost(0.02);
    expect(iface.sent).toEqual([{ In: true }, { In: true }]);
    iface.dispose();
  });
});
