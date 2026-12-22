// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { resetSlotAuthority, setAuthorityRanking, setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { invertedOverlay, constantOverlay, timedOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

function fixture() {
  const store = new SignalStore();
  store.register('S', 'Model/S', false, 'PLCOutputBool');
  return { store, writer: store.createWriter('interface:plc', 'interface') };
}

describe('signal overlay force', () => {
  it.each(['single', 'batch', 'path'] as const)('preserves raw and transforms exactly once on %s writes', mode => {
    const { store, writer } = fixture();
    const entry = invertedOverlay();
    const transform = vi.spyOn(entry, 'transform');
    const sink = vi.fn(); store.setForceSink(sink);
    store.setScenarioFault('S', entry); transform.mockClear();
    if (mode === 'single') writer.set('S', true);
    if (mode === 'batch') writer.setMany({ S: true });
    if (mode === 'path') writer.setByPath('Model/S', true);
    expect(transform).toHaveBeenCalledTimes(1);
    expect(store.getRaw('S')).toBe(true);
    expect(store.get('S')).toBe(false);
    expect(store.isForced('S')).toBe(false);
    expect(sink).not.toHaveBeenCalled();
    store.clearScenarioFault('S');
    expect(store.get('S')).toBe(true);
    expect(store.isScenarioFaulted('S')).toBe(false);
    expect(sink).not.toHaveBeenCalled();
  });

  it('remote ranking never removes the overlay or escapes the operator pin on an overlaid channel', () => {
    const { store } = fixture();
    setAuthorityRanking('strict'); setRemoteOwnershipActive(true);
    const remote = store.createWriter('multiuser', 'remote');
    store.setScenarioFault('S', constantOverlay(false));
    remote.set('S', true);
    expect(store.getRaw('S')).toBe(true);
    expect(store.get('S')).toBe(false);
    store.forceSignal('S', true);
    remote.setMany({ S: false });
    expect(store.get('S')).toBe(true);
    expect(store.getForcedValue('S')).toBe(true);
    expect(store.getRaw('S')).toBe(false);
    store.unforce('S'); expect(store.get('S')).toBe(false);
    expect(store.isScenarioFaulted('S')).toBe(true);
  });

  it.each([false, true])('unforce/unforceAll immediately use raw, changed under the pin: %s', changed => {
    for (const all of [false, true]) {
      const { store, writer } = fixture();
      store.setScenarioFault('S', invertedOverlay());
      store.forceSignal('S', false);
      writer.setMany({ S: changed });
      expect(store.getRaw('S')).toBe(changed);
      expect(store.get('S')).toBe(false);
      if (all) store.unforceAll(); else store.unforce('S');
      expect(store.get('S')).toBe(!changed);
    }
  });

  it('operator-pin negative control drops raw and invokes the force sink', () => {
    const { store, writer } = fixture();
    const sink = vi.fn(); store.setForceSink(sink);
    store.forceSignal('S', false); writer.set('S', true);
    expect(store.getRaw('S')).toBe(false);
    expect(sink).toHaveBeenCalledWith('S', false);
    store.unforce('S'); expect(store.get('S')).toBe(false);
  });

  it('retains the latest raw when replacing an overlay and keeps operator forcing on removal', () => {
    const { store, writer } = fixture();
    store.setScenarioFault('S', invertedOverlay()); writer.set('S', true);
    store.setScenarioFault('S', constantOverlay(true));
    expect(store.getRaw('S')).toBe(true);
    store.forceSignal('S', false); store.clearScenarioFault('S');
    expect(store.get('S')).toBe(false); expect(store.isForced('S')).toBe(true);
  });

  it('advances only on simulation time, including transitions while operator-pinned', () => {
    const { store } = fixture();
    store.setScenarioFault('S', timedOverlay(0.5));
    const fresh = store.getLastUpdateTs('S');
    store.updateScenarioFaults(0.49); expect(store.get('S')).toBe(false);
    store.forceSignal('S', false);
    store.updateScenarioFaults(0.5); expect(store.get('S')).toBe(false);
    store.unforce('S'); expect(store.get('S')).toBe(true);
    expect(store.getLastUpdateTs('S')).toBe(fresh);
  });

  it('notifies installation/removal and allows unsubscribe across model clears', () => {
    const { store } = fixture();
    const cb = vi.fn(); const off = store.onScenarioFaultsChanged(cb);
    store.setScenarioFault('S', invertedOverlay());
    store.clearScenarioFault('S'); store.clearScenarioFault('S');
    store.setScenarioFault('S', invertedOverlay()); store.clear();
    expect(cb).toHaveBeenCalledTimes(4);
    off(); store.register('S', 'S', false);
    store.setScenarioFault('S', invertedOverlay());
    expect(cb).toHaveBeenCalledTimes(4);
  });

  it('pays no map lookup or transformation on writes without installed overlays', () => {
    const { store, writer } = fixture();
    const map = store.getScenarioFaults();
    const get = vi.spyOn(map, 'get');
    writer.set('S', true); writer.setMany({ S: false });
    expect(get).not.toHaveBeenCalled();
    expect(store.getRaw('S')).toBe(false);
  });

  it.each(['single', 'batch'] as const)('records forced conflicts while retaining faulted raw samples (%s)', mode => {
    const { store, writer } = fixture();
    store.setScenarioFault('S', invertedOverlay());
    store.forceSignal('S', true);
    for (let i = 0; i < 2; i++) {
      if (mode === 'single') writer.set('S', true); else writer.setMany({ S: true });
    }
    expect(store.getWriteConflicts()).toEqual([expect.objectContaining({
      slotId: 'S', writerId: 'interface:plc', reason: 'authority-forced', writeCount: 2,
    })]);
    expect(store.getRaw('S')).toBe(true);
    expect(store.get('S')).toBe(true);
    store.unforce('S'); expect(store.get('S')).toBe(false);
  });

  it.each([false, true])('notifies deadline changes once after the entire batch, including pinned channels (%s)', pinned => {
    const { store, writer } = fixture();
    store.register('T', 'Model/T', false);
    for (const name of ['S', 'T']) {
      let due = Infinity;
      store.setScenarioFault(name, {
        transform(raw, now) { if (raw) due = now + 1; return raw; },
        nextTransition: () => due,
      });
      if (pinned) store.forceSignal(name, false);
    }
    const changed = vi.fn(() => {
      expect(store.getRaw('S')).toBe(true); expect(store.getRaw('T')).toBe(true);
      expect(store.get('S')).toBe(!pinned); expect(store.get('T')).toBe(!pinned);
      expect([...store.getScenarioFaults().values()].map(e => e.nextTransition(0))).toEqual([1, 1]);
    });
    store.onScenarioFaultsChanged(changed);
    writer.setMany({ S: true, T: true });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it.each([[10, 100], [100, 10]])('rebases pending deadlines on clock acquisition and release (%s -> %s)', (continuousStart, desStart) => {
    const { store } = fixture();
    let continuous = continuousStart, des = desStart;
    store.useScenarioFaultClock(() => continuous);
    const overlay = timedOverlay(continuous + 0.5);
    const rebase = vi.spyOn(overlay, 'rebaseTime');
    store.setScenarioFault('S', overlay);
    const release = store.useScenarioFaultClock(() => des);
    expect(rebase).toHaveBeenLastCalledWith(continuous, des);
    expect(overlay.nextTransition(des)).toBe(des + 0.5);
    des += 0.25; store.updateScenarioFaults(des);
    expect(store.get('S')).toBe(false);
    continuous += 1;
    release();
    expect(rebase).toHaveBeenLastCalledWith(des, continuous);
    expect(overlay.nextTransition(continuous)).toBe(continuous + 0.25);
    store.updateScenarioFaults(continuous + 0.24); expect(store.get('S')).toBe(false);
    continuous += 0.25;
    store.updateScenarioFaults(continuous); expect(store.get('S')).toBe(true);
    release(); // A repeated release must not shift deadlines again.
    expect(rebase).toHaveBeenCalledTimes(2);
  });
});
