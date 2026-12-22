// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';

function fixture() {
  const store = new SignalStore();
  store.register('A', 'Model/A', false, 'PLCInputBool');
  store.register('B', 'Model/B', false, 'PLCInputBool');
  const observer = vi.fn();
  store.setWriteAttemptObserver(observer);
  return { store, observer, writer: store.createWriter('operator', 'hmi') };
}

describe('SignalStore write attempt observer', () => {
  it('reports raw set, setByPath and identified writer handles at entry', () => {
    const { store, observer, writer } = fixture();
    store.set('A', true);
    store.setByPath('Model/A', false);
    writer.set('A', true);
    writer.setByPath('Model/B', true);
    expect(observer.mock.calls).toEqual([
      ['A', 'unknown', 'plugin'], ['A', 'unknown', 'plugin'],
      ['A', 'operator', 'hmi'], ['B', 'operator', 'hmi'],
    ]);
  });
  it('reports one attempt per batch entry, including unchanged and forced values', () => {
    const { store, observer, writer } = fixture();
    store.forceSignal('B', false); observer.mockClear();
    writer.setMany({ A: false, B: true });
    expect(observer.mock.calls).toEqual([['A', 'operator', 'hmi'], ['B', 'operator', 'hmi']]);
    expect(store.get('B')).toBe(false);
    observer.mockClear(); store.setMany({ A: false, B: false });
    expect(observer.mock.calls).toEqual([['A', 'unknown', 'plugin'], ['B', 'unknown', 'plugin']]);
  });
  it('reports before equality and value validation', () => {
    const { store, observer, writer } = fixture();
    writer.set('A', false);
    store.register('Text', 'Model/Text', '', 'PLCInputText');
    writer.set('Text', 123);
    expect(observer.mock.calls).toEqual([['A', 'operator', 'hmi'], ['Text', 'operator', 'hmi']]);
    expect(store.get('Text')).toBe('');
  });
  it.each(['single', 'batch', 'force'] as const)('only reports the outer %s write when a listener writes again', mode => {
    const { store, observer, writer } = fixture();
    store.subscribe('A', () => writer.set('B', true));
    if (mode === 'single') writer.set('A', true);
    if (mode === 'batch') writer.setMany({ A: true });
    if (mode === 'force') store.forceSignal('A', true);
    expect(observer).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith('A', mode === 'force' ? 'hmi:force' : 'operator', 'hmi');
    expect(store.get('B')).toBe(true);
  });
  it('suppresses re-entry from the observer itself across all write entrances', () => {
    const { store, writer } = fixture();
    const observer = vi.fn(() => { writer.setMany({ B: true }); store.forceSignal('B', false); });
    store.setWriteAttemptObserver(observer);
    writer.set('A', true);
    expect(observer).toHaveBeenCalledTimes(1);
  });
  it('reports operator force as hmi:force but never unforce or unforceAll', () => {
    const { store, observer } = fixture();
    store.forceSignal('A', false);
    expect(observer).toHaveBeenCalledExactlyOnceWith('A', 'hmi:force', 'hmi');
    store.unforce('A'); store.unforceAll();
    expect(observer).toHaveBeenCalledTimes(1);
  });
  it('restores depth after an observer throws', () => {
    const { store, observer, writer } = fixture();
    observer.mockImplementationOnce(() => { throw new Error('observer'); });
    expect(() => writer.set('A', true)).toThrow('observer');
    writer.set('B', true);
    expect(observer).toHaveBeenCalledTimes(2);
  });
  it('removes the observer without changing single, batch or force writes', () => {
    const { store, observer, writer } = fixture();
    store.setWriteAttemptObserver(null);
    writer.set('A', true); writer.setMany({ B: true }); store.forceSignal('A', false);
    expect(observer).not.toHaveBeenCalled();
    expect(store.get('A')).toBe(false); expect(store.get('B')).toBe(true);
  });
  it('command enablement queries never write or notify an observer', () => {
    const { store, observer, writer } = fixture();
    const registry = new CommandRegistry();
    const impl = { enabled: () => true as const, run: () => writer.set('A', true) };
    registry.register({ id: 'test.write', label: 'Write', scope: 'none', readOnly: false, macro: false,
      available: true, unavailableReason: '', argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    expect(registry.enabled('test.write', {}, { signalStore: store } as RVViewer)).toBe(true);
    expect(observer).not.toHaveBeenCalled();
  });
});
