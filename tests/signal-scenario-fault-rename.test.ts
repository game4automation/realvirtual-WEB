// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { invertedOverlay, timedOverlay } from './helpers/signal-overlay-fixture';

describe('name-indexed overlay lifecycle (component lifecycle belongs to piece B)', () => {
  it('moves raw, transformation and operator pin through rename and its inverse undo/redo phases', () => {
    const store = new SignalStore(); store.register('Old', 'Model/S', false);
    const overlay = invertedOverlay(); store.setScenarioFault('Old', overlay);
    const writer = store.createWriter('interface:plc', 'interface'); writer.set('Old', true);
    store.forceSignal('Old', true);
    const cb = vi.fn(); const off = store.onScenarioFaultsChanged(cb);
    for (const [from, to] of [['Old', 'New'], ['New', 'Old'], ['Old', 'New']]) {
      store.beginRename(from, to); store.renameSignal(from, to); store.endRename(from, to);
      expect(store.get(from)).toBeUndefined(); expect(store.getRaw(from)).toBeUndefined();
      expect(store.isScenarioFaulted(from)).toBe(false);
      expect(store.getScenarioFaults().get(to)).toBe(overlay);
      expect(store.getRaw(to)).toBe(true); expect(store.getForcedValue(to)).toBe(true);
    }
    store.unforce('New'); expect(store.get('New')).toBe(false);
    expect(cb).toHaveBeenCalledTimes(3); off();
  });

  it('keeps a pending timed transition through rename and removes it with the last owner', () => {
    const store = new SignalStore(); store.register('Old', 'Model/S', false);
    store.setScenarioFault('Old', timedOverlay(0.5)); store.renameSignal('Old', 'New');
    store.updateScenarioFaults(0.5); expect(store.get('New')).toBe(true);
    store.unregisterPath('Model/S'); store.updateScenarioFaults(100);
    expect(store.get('New')).toBeUndefined(); expect(store.getRaw('New')).toBeUndefined();
    expect(store.getScenarioFaults().size).toBe(0);
  });

  it('does not resurrect a signal removed before its deadline; prefix removal and model clear discard raw', () => {
    const store = new SignalStore();
    for (const name of ['Temp.A', 'Keep']) {
      store.register(name, `Model/${name}`, false); store.setScenarioFault(name, timedOverlay(1));
    }
    store.unregisterByPrefix('Temp.'); store.updateScenarioFaults(1);
    expect(store.get('Temp.A')).toBeUndefined(); expect(store.getRaw('Temp.A')).toBeUndefined();
    expect(store.get('Keep')).toBe(true);
    store.clear(); store.updateScenarioFaults(100);
    expect(store.getScenarioFaults().size).toBe(0); expect(store.getRaw('Keep')).toBeUndefined();
    store.register('Keep', 'Model/Keep', false); expect(store.getRaw('Keep')).toBe(false);
  });

  it('keeps an overlay until the final registration owner is released', () => {
    const store = new SignalStore(); store.register('S', 'A/S', false); store.register('S', 'B/S', false);
    store.setScenarioFault('S', invertedOverlay()); store.unregisterPath('A/S');
    expect(store.isScenarioFaulted('S')).toBe(true);
    store.unregisterPath('B/S'); expect(store.isScenarioFaulted('S')).toBe(false);
  });
});
