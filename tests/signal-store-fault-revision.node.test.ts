// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { constantOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

function fixture() {
  const store = new SignalStore();
  for (const name of ['Temp.A', 'Temp.B', 'Temp.Plain', 'Keep']) {
    store.register(name, `Model/${name}`, false, 'PLCOutputBool');
  }
  store.setScenarioFault('Temp.A', constantOverlay(true));
  store.setScenarioFault('Temp.B', constantOverlay(true));
  expect(store.getForced().size).toBe(0);
  return store;
}

function revisions(store: SignalStore) {
  return ['Temp.A', 'Temp.B', 'Temp.Plain', 'Keep'].map(name => store.forceRevision(name));
}

describe('structural scenario fault revisions without operator pins', () => {
  it('advances every discarded fault before the clear notification and retains revisions across reload', () => {
    const store = fixture();
    const observed: number[][] = [];
    store.onScenarioFaultsChanged(() => observed.push(revisions(store)));

    store.clear();
    expect(observed).toEqual([[2, 2, 0, 0]]);
    expect(store.getScenarioFaults().size).toBe(0);
    store.clear();
    expect(observed).toHaveLength(1);
    store.register('Temp.A', 'Model/Temp.A', false, 'PLCOutputBool');
    expect(revisions(store)).toEqual([2, 2, 0, 0]);
  });

  it('advances only removed faults before prefix notifications', () => {
    const store = fixture();
    store.setScenarioFault('Keep', constantOverlay(true));
    const observed: number[][] = [];
    store.onScenarioFaultsChanged(() => observed.push(revisions(store)));

    expect(store.unregisterByPrefix('Temp.')).toBe(3);
    expect(observed).toEqual([[2, 2, 0, 1]]);
    expect(store.isScenarioFaulted('Keep')).toBe(true);
    expect(store.unregisterByPrefix('Temp.')).toBe(0);
    expect(store.unregisterByPrefix('')).toBe(0);
    expect(observed).toHaveLength(1);
    expect(revisions(store)).toEqual([2, 2, 0, 1]);
  });

  it('advances a fault only when unregisterPath releases its final owner', () => {
    const store = fixture();
    store.register('Temp.A', 'Other/A', false, 'PLCOutputBool');
    const observed: number[][] = [];
    store.onScenarioFaultsChanged(() => observed.push(revisions(store)));

    store.unregisterPath('Model/Temp.A');
    expect(store.isScenarioFaulted('Temp.A')).toBe(true);
    expect(revisions(store)).toEqual([1, 1, 0, 0]);
    expect(observed).toEqual([]);
    store.unregisterPath('Other/A');
    expect(observed).toEqual([[2, 1, 0, 0]]);
    expect(store.isScenarioFaulted('Temp.A')).toBe(false);
    store.unregisterPath('Other/A');
    store.unregisterPath('Model/Temp.Plain');
    expect(revisions(store)).toEqual([2, 1, 0, 0]);
    expect(observed).toHaveLength(1);
  });

  it('advances both names before rename notifications, including a move back', () => {
    const store = fixture();
    const overlay = store.getScenarioFaults().get('Temp.A');
    const observed: number[][] = [];
    store.onScenarioFaultsChanged(() => {
      observed.push(['Temp.A', 'Renamed'].map(name => store.forceRevision(name)));
    });

    expect(store.renameSignal('Temp.A', 'Renamed')).toBe(true);
    expect(observed).toEqual([[2, 1]]);
    expect(store.getScenarioFaults().get('Renamed')).toBe(overlay);
    expect(store.isScenarioFaulted('Temp.A')).toBe(false);
    expect(store.renameSignal('Renamed', 'Temp.A')).toBe(true);
    expect(observed).toEqual([[2, 1], [3, 2]]);
    expect(store.getScenarioFaults().get('Temp.A')).toBe(overlay);

    expect(store.renameSignal('Temp.A', 'Temp.A')).toBe(false);
    expect(store.renameSignal('Missing', 'Unused')).toBe(false);
    expect(store.renameSignal('Temp.Plain', 'PlainRenamed')).toBe(true);
    expect(store.forceRevision('Temp.Plain')).toBe(0);
    expect(store.forceRevision('PlainRenamed')).toBe(0);
    expect(observed).toHaveLength(2);
    expect(revisions(store)).toEqual([3, 1, 0, 0]);
  });
});
