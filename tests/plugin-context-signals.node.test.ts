// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { PluginContextImpl, type PluginSignalFacade } from '../src/core/rv-plugin-context';

describe('PluginContext identified signal writers (plugins 1, signals 6)', () => {
  it('forwards the writer identity, kind, options and values to the store', () => {
    const store = new SignalStore();
    store.register('Count', 'Signals/Count', 0);
    const context = new PluginContextImpl({ signalStore: store } as never).forPlugin('sample');
    const signals: PluginSignalFacade = context.signals!;
    const createWriter: SignalStore['createWriter'] = signals.createWriter;
    const writer = createWriter('sample:program', 'plugin', { slotContext: 'sample:Main' });

    expect(writer.writerId).toBe('sample:program');
    expect(writer.writerKind).toBe('plugin');
    expect(writer.slotContext).toBe('sample:Main');
    writer.setMany({ Count: 42 }, 100);

    expect(signals.get('Count')).toBe(42);
    expect(store.getWriterInventory()).toEqual([{
      signal: 'Count', writerId: 'sample:program', writerKind: 'plugin',
      slotContext: 'sample:Main', firstSeenAt: 100, writeCount: 1,
    }]);
    expect(() => createWriter('', 'plugin')).toThrow('writerId must not be empty');
  });

  it.each([false, true])('creates program and reset writers against the current model store (clear first: %s)', clearFirst => {
    const previous = new SignalStore();
    const current = new SignalStore();
    const viewer: { signalStore: SignalStore | null } = { signalStore: previous };
    const context = new PluginContextImpl(viewer as never).forPlugin('sample');
    const firstFacade = context.signals!;
    for (const store of [previous, current]) {
      store.register('Count', 'Signals/Count', 0);
      store.register('Initial', 'Signals/Initial', 0);
    }
    firstFacade.createWriter('sample:program', 'plugin').setMany({ Count: 1 }, 10);
    firstFacade.createWriter('sample:reset', 'plugin').setMany({ Initial: 2 }, 10);

    if (clearFirst) {
      viewer.signalStore = null;
      expect(context.signals).toBeNull();
    }
    viewer.signalStore = current;
    expect(context.signals).not.toBe(firstFacade);
    for (const [id, signal] of [['sample:program', 'Count'], ['sample:reset', 'Initial']]) {
      context.signals!.createWriter(id, 'plugin').setMany({ [signal]: 3 }, 20);
    }

    expect(previous.get('Count')).toBe(1);
    expect(previous.get('Initial')).toBe(2);
    expect(previous.getWriterInventory().every(entry => entry.writeCount === 1)).toBe(true);
    expect(current.get('Count')).toBe(3);
    expect(current.get('Initial')).toBe(3);
    expect(current.getWriterInventory().map(({ writerId }) => writerId))
      .toEqual(['sample:program', 'sample:reset']);
  });
});
