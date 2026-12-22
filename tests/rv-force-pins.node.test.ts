// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { ForcePins } from '../src/core/engine/rv-force-pins';
import { SignalStore } from '../src/core/engine/rv-signal-store';

describe('ForcePins', () => {
  it('counts equal sets and existing deletes with Map return values', () => {
    const pins = new ForcePins();
    expect(pins.revisionOf('A')).toBe(0);
    expect(pins.set('A', true)).toBe(pins);
    pins.set('A', true);
    expect(pins.revisionOf('A')).toBe(2);
    expect(pins.delete('A')).toBe(true);
    expect(pins.delete('A')).toBe(false);
    expect(pins.revisionOf('A')).toBe(3);
    expect(pins.revisionOf('untouched')).toBe(0);
  });

  it('clears each pin while retaining revisions across reuse', () => {
    const pins = new ForcePins([['A', true], ['B', false]]);
    pins.clear();
    expect(pins.size).toBe(0);
    expect(pins.revisionOf('A')).toBe(2);
    expect(pins.revisionOf('B')).toBe(2);
    pins.clear();
    pins.set('A', false);
    expect(pins.revisionOf('A')).toBe(3);
    expect(pins.revisionOf('B')).toBe(2);
  });

  it('replaces content and order, counting only additions, removals and changes', () => {
    const pins = new ForcePins([['A', true], ['B', false], ['C', true]]);
    pins.replace(new Map([['C', true], ['A', false], ['D', true]]));
    expect([...pins]).toEqual([['C', true], ['A', false], ['D', true]]);
    expect(['A', 'B', 'C', 'D'].map(name => pins.revisionOf(name))).toEqual([2, 2, 1, 1]);
    pins.replace(new Map(pins));
    pins.replace(pins);
    expect([...pins]).toEqual([['C', true], ['A', false], ['D', true]]);
    expect(['A', 'B', 'C', 'D'].map(name => pins.revisionOf(name))).toEqual([2, 2, 1, 1]);
    pins.bump('fault');
    expect(pins.revisionOf('fault')).toBe(1);
    expect(pins.has('fault')).toBe(false);
  });
});

describe('SignalStore force revision integration', () => {
  it('publishes revisions before value listeners run', () => {
    const store = new SignalStore();
    store.register('A', 'Model/A', false, 'PLCOutputBool');
    const observed: number[] = [];
    store.subscribe('A', () => observed.push(store.forceRevision('A')));
    store.forceSignal('A', true);
    expect(observed).toEqual([1]);
  });

  it('advances both revisions when renameSignal moves a force pin', () => {
    const store = new SignalStore();
    store.register('DB.Start', 'Asset/Cell/Start', false, 'PLCInputBool');
    store.buildIndex();
    store.forceSignal('DB.Start', true);
    expect(store.forceRevision('DB.Start')).toBe(1);
    expect(store.forceRevision('DB.Go')).toBe(0);
    store.renameSignal('DB.Start', 'DB.Go');
    expect(store.forceRevision('DB.Start')).toBe(2);
    expect(store.forceRevision('DB.Go')).toBe(1);
    expect(store.getForcedValue('DB.Go')).toBe(true);
  });
});
