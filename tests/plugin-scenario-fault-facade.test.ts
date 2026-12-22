// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { invertedOverlay } from './helpers/signal-overlay-fixture';

function context() {
  const viewer = { signalStore: new SignalStore(), drives: [], registry: null, transportManager: null };
  return { viewer, root: new PluginContextImpl(viewer as never) };
}

it('hands out scenarioFaults only to the identified scenario:fault context', () => {
  const { root, viewer } = context();
  const store = viewer.signalStore;
  store.register('S', 'Signals/S', false);
  expect(root.signals!.scenarioFaults).toBeUndefined();
  expect(root.forPlugin('training').signals!.scenarioFaults).toBeUndefined();
  expect(root.forPlugin('other-plugin').signals!.createWriter('scenario:fault', 'plugin'))
    .not.toHaveProperty('scenarioFaults');
  expect(root.forPlugin('other-plugin').signals).not.toHaveProperty('setScenarioFault');
  expect(root.forPlugin('other-plugin').signals).not.toHaveProperty('clearScenarioFault');
  const facade = root.forPlugin('scenario:fault').signals!;
  const faults = facade.scenarioFaults!;
  expect(Object.keys(faults).sort()).toEqual(['clear', 'getAll', 'getRaw', 'isFaulted', 'set']);
  const sink = vi.fn(); store.setForceSink(sink);
  faults.set('S', invertedOverlay());
  expect(faults.isFaulted('S')).toBe(true);
  expect(faults.getAll().size).toBe(1);
  expect(faults.getRaw('S')).toBe(false);
  expect(facade.get('S')).toBe(true);
  store.createWriter('interface:plc', 'interface').set('S', true);
  expect(faults.getRaw('S')).toBe(true);
  expect(facade.get('S')).toBe(false);
  expect(store.getWriterInventory().some(w => w.writerId === 'scenario:fault' && w.writerKind === 'plugin')).toBe(true);
  faults.clear('S');
  expect(faults.isFaulted('S')).toBe(false);
  expect(facade.get('S')).toBe(true);
  expect(sink).not.toHaveBeenCalled();
});

it('keeps the capability live across model clear and a replacement store', () => {
  const { root, viewer } = context();
  const ctx = root.forPlugin('scenario:fault');
  const first = ctx.signals!;
  expect(ctx.signals).toBe(first);
  (viewer as { signalStore: SignalStore | null }).signalStore = null;
  expect(ctx.signals).toBeNull();
  viewer.signalStore = new SignalStore();
  viewer.signalStore.register('New', 'Signals/New', false);
  const next = ctx.signals!;
  expect(next).not.toBe(first);
  next.scenarioFaults!.set('New', invertedOverlay());
  expect(viewer.signalStore.get('New')).toBe(true);
  expect(first.scenarioFaults!.isFaulted('New')).toBe(false);
  viewer.signalStore.clear();
  expect(next.scenarioFaults!.isFaulted('New')).toBe(false);
});

it('hands the test:fault context the fault facade while training remains unprivileged', () => {
  const { root, viewer } = context();
  viewer.signalStore.register('Test', 'Test', false);
  const faults = root.forPlugin('test:fault').signals!.scenarioFaults!;
  expect(faults).toBeDefined();
  expect(root.forPlugin('training').signals!.scenarioFaults).toBeUndefined();
  faults.set('Test', { ...invertedOverlay(), writer: { writerId: 'test:fault', writerKind: 'plugin' } });
  expect(viewer.signalStore.get('Test')).toBe(true);
  faults.clear('Test');
  expect(viewer.signalStore.get('Test')).toBe(false);
});

it.each([
  ['test:fault', undefined],
  ['test:fault', 'scenario:fault'],
  ['test:fault', 'foreign'],
  ['scenario:fault', 'test:fault'],
  ['scenario:fault', 'foreign'],
])('rejects writer %s / %s before mutation', (contextId, writerId) => {
  const { root, viewer } = context();
  const store = viewer.signalStore;
  store.register('S', 'S', false);
  const before = store.forceRevision('S');
  const changed = vi.fn();
  store.onScenarioFaultsChanged(changed);
  const overlay = { ...invertedOverlay(),
    ...(writerId ? { writer: { writerId, writerKind: 'plugin' as const } } : {}) };
  expect(() => root.forPlugin(contextId!).signals!.scenarioFaults!.set('S', overlay)).toThrow('writer');
  expect(store.forceRevision('S')).toBe(before);
  expect(store.getScenarioFaults().size).toBe(0);
  expect(store.getWriterInventory()).toEqual([]);
  expect(store.get('S')).toBe(false);
  expect(changed).not.toHaveBeenCalled();
});
