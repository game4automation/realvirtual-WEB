// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { followerWriteGate, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-flag';

afterEach(() => { vi.restoreAllMocks(); });

function fixture() {
  const store = new SignalStore();
  store.register('A', 'Model/A', false, 'PLCInputBool');
  store.register('B', 'Model/B', false, 'PLCInputBool');
  const observer = vi.fn();
  const changed = vi.fn();
  const sink = vi.fn();
  store.setWriteAttemptObserver(observer);
  store.observeWrites(changed);
  store.setForceSink(sink);
  const gate = vi.fn(followerWriteGate);
  store.setWriteGate(gate);
  return { store, observer, changed, sink, gate, writer: store.createWriter('component:test', 'component') };
}

describe('follower gate and write-attempt observer merge', () => {
  it.each(['set', 'path', 'batch', 'raw', 'raw-path', 'raw-batch', 'force'] as const)
  ('reports refused %s attempts while counting one synchronous init default and mutating no values', mode => {
    const { store, observer, changed, sink, gate, writer } = fixture();
    const version = store.version;
    store.runInitDefaults(() => {
      if (mode === 'set') writer.set('A', true);
      if (mode === 'path') writer.setByPath('Model/A', true);
      if (mode === 'batch') writer.setMany({ A: true, B: true });
      if (mode === 'raw') store.set('A', true);
      if (mode === 'raw-path') store.setByPath('Model/A', true);
      if (mode === 'raw-batch') store.setMany({ A: true, B: true });
      if (mode === 'force') store.forceSignal('A', true);
      expect(store.initDefaultWindowOpen()).toBe(true);
      expect(store.initDefaultWriteCount()).toBe(1);
    });
    const id = mode === 'force' ? 'hmi:force' : mode.startsWith('raw') ? 'unknown' : writer.writerId;
    const kind = mode === 'force' ? 'hmi' : mode.startsWith('raw') ? 'plugin' : writer.writerKind;
    expect(observer.mock.calls).toEqual(mode.endsWith('batch')
      ? [['A', id, kind], ['B', id, kind]] : [['A', id, kind]]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(store.get('A')).toBe(false);
    expect(store.get('B')).toBe(false);
    expect(store.getForced().size).toBe(0);
    expect(store.version).toBe(version);
    expect(store.initDefaultWindowOpen()).toBe(false);
    expect(store.rejectedWriterIds()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
  });

  it('applies a replicated path write through the gate exactly once and reports its resolved signal', () => {
    const { store, observer, gate } = fixture();
    store.createWriter(MULTIUSER_WRITER_ID, 'remote').setByPath('Model/A', true);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledExactlyOnceWith('A', MULTIUSER_WRITER_ID, 'remote');
    expect(store.get('A')).toBe(true);
    expect(store.initDefaultWriteCount()).toBe(0);
  });

  it('restores attempt depth after a refused bulk observer throws', () => {
    const { store, observer, writer } = fixture();
    observer.mockImplementationOnce(() => { throw new Error('observer'); });
    store.runInitDefaults(() => {
      expect(() => writer.setMany({ A: true })).toThrow('observer');
      writer.set('B', true);
    });
    expect(observer.mock.calls).toEqual([
      ['A', writer.writerId, writer.writerKind], ['B', writer.writerId, writer.writerKind],
    ]);
    expect(store.initDefaultWriteCount()).toBe(2);
    expect(store.get('A')).toBe(false);
    expect(store.get('B')).toBe(false);
  });

  it('suppresses nested attempts from a refused bulk observer without counting a gate twice', () => {
    const { store, observer, gate, writer } = fixture();
    observer.mockImplementation(() => writer.set('B', true));
    store.runInitDefaults(() => writer.setMany({ A: true }));
    expect(observer).toHaveBeenCalledExactlyOnceWith('A', writer.writerId, writer.writerKind);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(store.initDefaultWriteCount()).toBe(2);
    expect(store.get('B')).toBe(false);
  });

  it.each(['install', 'unforce', 'unforce-all'] as const)
  ('checks the gate exactly once when an accepted %s operation applies an overlay', mode => {
    const store = new SignalStore();
    store.register('A', 'Model/A', 1, 'PLCInputFloat');
    const overlay = { configurationKey: 'offset', transform: (v: boolean | number) => Number(v) + 1, nextTransition: () => Infinity };
    if (mode !== 'install') {
      store.setScenarioFault('A', overlay);
      store.forceSignal('A', 10);
    }
    const gate = vi.fn(() => true);
    store.setWriteGate(gate);
    if (mode === 'install') store.setScenarioFault('A', overlay);
    if (mode === 'unforce') store.unforce('A');
    if (mode === 'unforce-all') store.unforceAll();
    expect(gate).toHaveBeenCalledTimes(1);
    expect(store.get('A')).toBe(2);
  });
});
