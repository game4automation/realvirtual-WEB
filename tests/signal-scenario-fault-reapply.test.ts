// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { wireBoolSignal } from '../src/core/engine/rv-signal-wiring';
import { invertedOverlay, timedOverlay } from './helpers/signal-overlay-fixture';

describe('overlay reset and registered-input replay (signals rule 7)', () => {
  it('replays the effective level once without transforming it again or broadcasting', () => {
    const store = new SignalStore(); store.register('S', 'Model/S', false, 'PLCOutputBool');
    const entry = invertedOverlay(); const evalSpy = vi.spyOn(entry, 'transform');
    store.setScenarioFault('S', entry);
    const replay = new SignalReapplyRegistry(); const setter = vi.fn();
    const wire = wireBoolSignal(store, 'Model/S', setter, undefined, replay);
    const historian = vi.fn(); store.subscribe('S', historian);
    setter.mockClear(); evalSpy.mockClear();
    replay.reapplyAll();
    expect(setter).toHaveBeenCalledTimes(1);
    expect(setter).toHaveBeenCalledWith(true, { replay: true });
    expect(evalSpy).not.toHaveBeenCalled(); expect(historian).not.toHaveBeenCalled();
    const resetWriter = store.createWriter('component:reset', 'component');
    resetWriter.set('S', true); // reset/replay writes a new RAW value
    expect(store.getRaw('S')).toBe(true); expect(store.get('S')).toBe(false);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    setter.mockClear(); replay.reapplyAll();
    expect(setter).toHaveBeenCalledTimes(1);
    expect(setter).toHaveBeenCalledWith(false, { replay: true });
    expect(store.isScenarioFaulted('S')).toBe(true);
    wire.unsubscribe();
  });

  it('rebases pending deadlines when reset rewinds simulation time', () => {
    const store = new SignalStore(); store.register('S', 'S', false);
    store.updateScenarioFaults(10); store.setScenarioFault('S', timedOverlay(10.5));
    store.updateScenarioFaults(10.2); store.updateScenarioFaults(0);
    store.updateScenarioFaults(0.299); expect(store.get('S')).toBe(false);
    store.updateScenarioFaults(0.301); expect(store.get('S')).toBe(true);
    expect(store.isScenarioFaulted('S')).toBe(true);
  });
});
