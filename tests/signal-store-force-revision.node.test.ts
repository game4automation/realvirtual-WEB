// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { constantOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

function fixture() {
  const store = new SignalStore();
  for (const name of ['A', 'B', 'C']) store.register(name, `Model/${name}`, false, 'PLCOutputBool');
  return store;
}

describe('SignalStore force revisions', () => {
  it('counts equal forces and releases before the existing sink and global notifications', () => {
    const store = fixture();
    const notifications: unknown[][] = [];
    const revisions: number[][] = [];
    const pins: [string, boolean | number | string][][] = [];
    const sink = vi.fn((name: string) => store.forceRevision(name));
    store.setForceSink(sink);
    store.subscribeForce((...args) => {
      notifications.push(args);
      revisions.push(['A', 'B'].map(name => store.forceRevision(name)));
      pins.push([...store.getForced()]);
    });
    expect(store.forceRevision('A')).toBe(0);
    expect(store.forceRevision('untouched')).toBe(0);
    store.forceSignal('A', true);
    store.forceSignal('A', true);
    store.unforce('A');
    store.forceSignal('A', false);
    store.forceSignal('B', true);
    store.unforceAll();
    expect(notifications).toEqual([[], [], [], [], [], []]);
    expect(revisions).toEqual([[1, 0], [2, 0], [3, 0], [4, 0], [4, 1], [5, 2]]);
    expect(pins).toEqual([
      [['A', true]], [['A', true]], [], [['A', false]], [['A', false], ['B', true]], [],
    ]);
    expect(sink.mock.calls).toEqual([
      ['A', true], ['A', true], ['A', null], ['A', false], ['B', true], ['A', null], ['B', null],
    ]);
    expect(sink.mock.results.map(result => result.value)).toEqual([1, 2, 3, 4, 1, 5, 2]);
    // Releasing an ordinary pin retains the current effective value.
    expect(store.get('A')).toBe(false);
    expect(store.get('B')).toBe(true);
    store.unforce('A');
    store.unforceAll();
    store.clearScenarioFault('A');
    expect(notifications).toHaveLength(6);
    expect(store.forceRevision('A')).toBe(5);
    expect(store.forceRevision('B')).toBe(2);
    expect(store.forceRevision('C')).toBe(0);
  });

  it('advances all bulk-release revisions before the first sink callback', () => {
    const store = fixture();
    store.forceSignal('A', true);
    store.forceSignal('B', true);
    const observed: number[][] = [];
    store.setForceSink(() => observed.push(['A', 'B'].map(name => store.forceRevision(name))));
    store.unforceAll();
    expect(observed).toEqual([[2, 2], [2, 2]]);
  });

  it('compares replacement pins and preserves the silent restore behavior', () => {
    const store = fixture();
    const notify = vi.fn();
    const sink = vi.fn();
    store.subscribeForce(notify);
    store.setForceSink(sink);
    store.replaceForcePins(new Map([['A', true], ['B', false]]));
    store.replaceForcePins(new Map([['A', true], ['B', true], ['C', false]]));
    expect(['A', 'B', 'C'].map(name => store.forceRevision(name))).toEqual([1, 2, 1]);
    store.replaceForcePins(new Map([['A', true], ['C', false]]));
    expect(store.forceRevision('B')).toBe(3);
    store.replaceForcePins(store.getForced());
    expect(['A', 'B', 'C'].map(name => store.forceRevision(name))).toEqual([1, 3, 1]);
    expect(store.get('A')).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
    expect(store.getWriterInventory()).toEqual([]);
  });

  it('retains revisions across clear, including pins without registered signals', () => {
    const store = fixture();
    store.replaceForcePins(new Map([['A', true], ['orphan', false]]));
    const notify = vi.fn();
    const sink = vi.fn();
    store.subscribeForce(notify);
    store.setForceSink(sink);
    store.clear();
    expect(store.size).toBe(0);
    expect(store.forcedCount).toBe(0);
    expect(store.forceRevision('A')).toBe(2);
    expect(store.forceRevision('orphan')).toBe(2);
    expect(store.forceRevision('B')).toBe(0);
    store.clear();
    expect(store.forceRevision('A')).toBe(2);
    store.register('A', 'Model/A', false);
    store.forceSignal('A', true);
    expect(store.forceRevision('A')).toBe(3);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith('A', true);
  });

  it('counts actual fault replacements and removal before fault listeners', () => {
    const store = fixture();
    const fault = constantOverlay(true);
    const observed: number[] = [];
    const sink = vi.fn();
    store.setForceSink(sink);
    store.onScenarioFaultsChanged(() => observed.push(store.forceRevision('A')));
    store.setScenarioFault('A', fault);
    store.setScenarioFault('A', fault);
    store.setScenarioFault('A', constantOverlay(true));
    expect(store.getRaw('A')).toBe(false);
    expect(store.get('A')).toBe(true);
    store.clearScenarioFault('A');
    store.clearScenarioFault('A');
    expect(observed).toEqual([1, 1, 2, 3]);
    expect(store.get('A')).toBe(false);
    expect(store.forceRevision('B')).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });

  it('does not count rejected kinds or absent releases and preserves unknown-name acceptance', () => {
    const store = fixture();
    const notify = vi.fn();
    const sink = vi.fn();
    store.subscribeForce(notify);
    store.setForceSink(sink);
    store.forceSignal('A', 'invalid text');
    store.unforce('A');
    store.unforceAll();
    store.clearScenarioFault('A');
    expect(store.forceRevision('A')).toBe(0);
    expect(store.getWriterInventory()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
    // The existing public API accepts unknown names, so this is an accepted force.
    store.forceSignal('unknown', true);
    expect(store.getForcedValue('unknown')).toBe(true);
    expect(store.forceRevision('unknown')).toBe(1);
    store.forceSignal('A', true);
    store.forceSignal('A', 'invalid text under an existing pin');
    expect(store.forceRevision('A')).toBe(1);
    expect(store.getForcedValue('A')).toBe(true);
    expect(store.rejectedKind).toBe(2);
  });

  it('keeps public writer inventory rows and counts independent of revision reads', () => {
    const store = fixture();
    const equivalent = fixture();
    for (const current of [store, equivalent]) {
      expect(current.getWriterInventory()).toHaveLength(0);
      current.forceSignal('A', true);
      expect(current.getWriterInventory()).toHaveLength(1);
      if (current === store) current.forceRevision('A');
      current.forceSignal('A', true);
      current.unforce('A');
      current.unforceAll();
      expect(current.getWriterInventory().map(({ signal, writerId, writerKind, writeCount }) =>
        ({ signal, writerId, writerKind, writeCount }))).toEqual([
        { signal: 'A', writerId: 'hmi:force', writerKind: 'hmi', writeCount: 2 },
      ]);
    }
    expect(store.getWriterInventory().length).toBe(equivalent.getWriterInventory().length);
  });
});
