// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { SIGNAL_OVERLAY_SET_MISMATCH, type SignalOverlay } from '../src/core/engine/rv-signal-overlay';
import { cycleRunnerFixture } from './des/cycle-runner-fixture';

function overlay(value: number): SignalOverlay {
  return { configurationKey: JSON.stringify({ value }), transform: () => value, nextTransition: () => Infinity };
}
function world(entries: readonly [string, number][]) {
  const f = cycleRunnerFixture({ core: false });
  f.signalStore.register('S', 'Signals/S', 0, 'PLCOutputFloat');
  f.signalStore.register('T', 'Signals/T', 0, 'PLCOutputFloat');
  for (const [name, value] of entries) f.signalStore.setScenarioFault(name, overlay(value));
  f.start();
  return f;
}
describe('DES snapshots require the same active signal overlay set', () => {
  it('restores an equal set and configuration regardless of installation order or object identity', () => {
    const a = world([['S', 3], ['T', 7]]);
    const saved = JSON.parse(a.runner.snapshotJson());
    const b = world([['T', 7], ['S', 3]]);
    b.signalStore.createWriter('test', 'plugin').set('S', 99);
    b.runner.restoreFull(saved);
    expect(b.signalStore.getRaw('S')).toBe(0);
    expect(b.runner.fullSnapshot()).toEqual(saved);
  });
  for (const entries of [[['T', 3]], [['S', 4]], []] as [string, number][][]) {
    for (const json of [false, true]) it(`refuses a different channel/configuration set without mutation (${JSON.stringify(entries)}, json=${json})`, () => {
      const a = world([['S', 3]]), b = world(entries);
      const saved = a.runner.fullSnapshot();
      const before = b.runner.snapshotJson();
      const notified = vi.fn(), sink = vi.fn();
      b.signalStore.subscribe('S', notified); b.signalStore.setForceSink(sink);
      expect(() => json ? b.runner.restoreJson(JSON.stringify(saved)) : b.runner.restoreFull(saved)).toThrow(SIGNAL_OVERLAY_SET_MISMATCH);
      expect(b.runner.snapshotJson()).toBe(before);
      expect(notified).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled();
    });
  }
  it('also refuses a new fault-free snapshot after activating faults', () => {
    const a = world([]), b = world([['S', 3]]);
    const before = b.runner.snapshotJson();
    expect(() => b.runner.restoreFull(a.runner.fullSnapshot())).toThrow(SIGNAL_OVERLAY_SET_MISMATCH);
    expect(b.runner.snapshotJson()).toBe(before);
  });
  it('keeps fault-free models and old snapshots without the fingerprint compatible', () => {
    const a = world([]), b = world([]);
    const saved = a.runner.fullSnapshot();
    b.runner.restoreFull(saved);
    expect(b.runner.fullSnapshot()).toEqual(saved);
    delete saved.signalOverlayFingerprint;
    b.runner.restoreFull(saved);
    const recaptured = b.runner.fullSnapshot(); delete recaptured.signalOverlayFingerprint;
    expect(recaptured).toEqual(saved);
  });
});
