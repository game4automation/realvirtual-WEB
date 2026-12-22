// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { invertedOverlay } from './helpers/signal-overlay-fixture';
import { muApplierFixture } from './helpers/mu-applier-fixture';

describe('SignalStore writer identity and Phase-0 inventory', () => {
  it('identifies overlay writes as scenario:fault, independently of their raw writer', () => {
    const store = new SignalStore(); store.register('S', 'Model/S', false);
    const context = new PluginContextImpl(makePluginViewer(store) as never).forPlugin('scenario:fault');
    context.signals!.scenarioFaults!.set('S', invertedOverlay());
    store.createWriter('interface:plc', 'interface').set('S', true);
    expect(store.getWriterInventory().map(({ writerId, writerKind }) => ({ writerId, writerKind }))).toEqual([
      { writerId: 'scenario:fault', writerKind: 'plugin' },
      { writerId: 'interface:plc', writerKind: 'interface' },
    ]);
    expect(store.getWriterInventory().some(entry => entry.writerId === 'unknown')).toBe(false);
  });
  it('includes test:fault as an overlay writer without changing overlay identity', () => {
    const store = new SignalStore(); store.register('S', 'S', false);
    const overlay = Object.assign(invertedOverlay(), { writer: { writerId: 'test:fault', writerKind: 'plugin' as const } });
    new PluginContextImpl(makePluginViewer(store) as never).forPlugin('test:fault').signals!.scenarioFaults!.set('S', overlay);
    expect(store.getScenarioFaults().get('S')).toBe(overlay);
    expect(store.getWriterInventory()).toEqual([expect.objectContaining({ writerId: 'test:fault', writerKind: 'plugin' })]);
  });
  it('records MotionGroup occurrence identities separately for two placements of one file', () => {
    const store = new SignalStore();
    store.register('Left.X', 'Left/Setpoint', 0, 'PLCOutputFloat');
    store.register('Right.X', 'Right/Setpoint', 0, 'PLCOutputFloat');
    for (const [placement, signal] of [['left', 'Left.X'], ['right', 'Right.X']]) {
      store.createWriter(`component:MotionGroup:${placement}/nested#group`, 'component').set(signal, 10);
    }
    expect(store.getWriterInventory().map(({ writerId, writerKind }) => ({ writerId, writerKind }))).toEqual([
      { writerId: 'component:MotionGroup:left/nested#group', writerKind: 'component' },
      { writerId: 'component:MotionGroup:right/nested#group', writerKind: 'component' },
    ]);
  });
  it('forwards values through a named writer façade and records its identity', () => {
    const store = new SignalStore();
    store.register('Start', 'Cell/Signals/Start', false, 'PLCInputBool');
    const writer = store.createWriter(
      'component:test-drive',
      'component',
      { slotContext: 'Cell/Drive/Start' },
    );

    writer.set('Start', true, 100);

    expect(store.get('Start')).toBe(true);
    expect(store.getWriterInventory()).toEqual([{
      signal: 'Start',
      writerId: 'component:test-drive',
      writerKind: 'component',
      slotContext: 'Cell/Drive/Start',
      firstSeenAt: 100,
      writeCount: 1,
    }]);
  });

  it('deduplicates inventory by signal and writer while counting writes', () => {
    const store = new SignalStore();
    const writer = store.createWriter('interface:websocket-realtime', 'interface');

    writer.setMany({ A: 1, B: true }, 10);
    writer.set('A', 2, 20);
    writer.setMany({ A: 3 }, 30);

    const inventory = store.getWriterInventory()
      .sort((a, b) => a.signal.localeCompare(b.signal));
    expect(inventory.map(({ signal, writerId, writerKind, writeCount }) => ({
      signal,
      writerId,
      writerKind,
      writeCount,
    }))).toEqual([
      {
        signal: 'A',
        writerId: 'interface:websocket-realtime',
        writerKind: 'interface',
        writeCount: 3,
      },
      {
        signal: 'B',
        writerId: 'interface:websocket-realtime',
        writerKind: 'interface',
        writeCount: 1,
      },
    ]);
  });

  it('records an unclassified raw write as unknown and supports reset', () => {
    const store = new SignalStore();

    store.set('Raw', 42, 123);

    const inventory = store.getWriterInventory();
    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toMatchObject({
      signal: 'Raw',
      writerId: 'unknown',
      writeCount: 1,
    });
    store.resetWriterInventory();
    expect(store.getWriterInventory()).toEqual([]);
    expect(store.get('Raw')).toBe(42);
  });
});

describe('writer classification integration', () => {
  it('records the applier snapshot and delta as replication:multiuser, with no unknown writer', async () => {
    const f = muApplierFixture();
    f.store.register('RemoteStart', 'Cell/RemoteStart', false, 'PLCOutputBool');
    try {
      f.mode.enter();
      await f.apply(f.sender.snapshot({ signals: [{ name: 'RemoteStart', value: true }] }));
      await f.apply(f.sender.signalDelta([{ name: 'RemoteStart', value: false }]));
      expect(f.store.getWriterInventory()).toEqual([expect.objectContaining({
        signal: 'RemoteStart', writerId: 'replication:multiuser', writerKind: 'remote', writeCount: 2,
      })]);
    } finally { f.dispose(); }
  });
  it('provides the identified replication writer through the normal plugin signal facade', () => {
    const store = new SignalStore();
    store.register('RemoteStart', 'Cell/RemoteStart', false);
    const ctx = new PluginContextImpl({ signalStore: store } as ConstructorParameters<typeof PluginContextImpl>[0]);
    ctx.signals!.createWriter('replication:multiuser', 'remote').set('RemoteStart', true);
    expect(store.get('RemoteStart')).toBe(true);
    expect(store.getWriterInventory()[0]).toMatchObject({ writerId: 'replication:multiuser', writerKind: 'remote' });
  });
  it('keeps the plugin signal API compatible while binding the plugin id', () => {
    const store = new SignalStore();
    store.register('A', 'Signals/A', false);
    store.register('B', 'Signals/B', 0);
    const viewer = makePluginViewer(store);
    const context = new PluginContextImpl(viewer as never).forPlugin('legacy-plugin');
    const observed: SignalValue[] = [];
    const off = context.signals!.subscribe('A', (value) => observed.push(value));

    context.signals!.set('A', true);
    context.signals!.setMany({ B: 7 });
    off();

    expect(context.signals!.get('A')).toBe(true);
    expect(context.signals!.get('B')).toBe(7);
    expect(observed).toEqual([true]);
    expect(store.getWriterInventory().map(({ signal, writerId, writerKind }) => ({
      signal,
      writerId,
      writerKind,
    }))).toEqual([
      { signal: 'A', writerId: 'legacy-plugin', writerKind: 'plugin' },
      { signal: 'B', writerId: 'legacy-plugin', writerKind: 'plugin' },
    ]);
  });
});

function makePluginViewer(signalStore: SignalStore): Record<string, unknown> {
  return {
    signalStore,
    registry: null,
    transportManager: null,
    connectionState: 'Disconnected',
    camera: null,
    controls: null,
    drives: [],
    emit: () => {},
    on: () => () => {},
    loadModel: () => Promise.resolve({}),
    clearModel: () => {},
  };
}
