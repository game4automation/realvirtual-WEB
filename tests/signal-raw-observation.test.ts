// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { constantOverlay, invertedOverlay } from './helpers/signal-overlay-fixture';

describe('raw signal observations', () => {
  it('observes raw-only edges once, without broadcasting unchanged effective levels', () => {
    const store = new SignalStore(); store.register('S', 'Signals/S', false);
    store.setScenarioFault('S', constantOverlay(false));
    const effective = vi.fn(); const raw = vi.fn();
    const offEffective = store.subscribe('S', effective); const offRaw = store.subscribeRaw('S', raw);
    const writer = store.createWriter('interface:test', 'interface');
    writer.set('S', true); writer.set('S', true);
    expect(raw).toHaveBeenCalledTimes(1); expect(effective).not.toHaveBeenCalled();
    offRaw(); offEffective(); writer.set('S', false);
    expect(raw).toHaveBeenCalledTimes(1);
  });
  it('deduplicates raw notifications when effective values also change', () => {
    const store = new SignalStore(); store.register('S', 'Signals/S', false);
    store.setScenarioFault('S', invertedOverlay());
    const raw = vi.fn(); const off = store.subscribeRaw('S', raw);
    store.createWriter('interface:test', 'interface').set('S', true);
    expect(raw).toHaveBeenCalledTimes(1); off();
  });
  it('preserves batch consistency for raw-only updates beneath multiple overlays', () => {
    const store = new SignalStore();
    for (const name of ['A', 'B']) { store.register(name, `Signals/${name}`, false); store.setScenarioFault(name, constantOverlay(false)); }
    const seen: unknown[] = [];
    const off = store.subscribeRaw('A', () => seen.push([store.getRaw('A'), store.getRaw('B')]));
    store.createWriter('interface:test', 'interface').setMany({ A: true, B: true });
    expect(seen).toEqual([[true, true]]); off();
  });
  it('follows renames, cleans up through the original disposer, and releases on clear', () => {
    const store = new SignalStore(); store.register('S', 'Signals/S', false);
    store.setScenarioFault('S', constantOverlay(false));
    const raw = vi.fn(); const off = store.subscribeRaw('S', raw);
    store.renameSignal('S', 'T');
    store.createWriter('interface:test', 'interface').set('T', true);
    expect(raw).toHaveBeenCalledTimes(1); off();
    store.createWriter('interface:test', 'interface').set('T', false);
    expect(raw).toHaveBeenCalledTimes(1);
    store.subscribeRaw('T', raw); store.clear();
    store.register('T', 'Signals/T', false);
    store.createWriter('interface:test', 'interface').set('T', true);
    expect(raw).toHaveBeenCalledTimes(1);
  });
});
