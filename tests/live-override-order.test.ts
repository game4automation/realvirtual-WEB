// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Phase 5 of plan-182: Live-Override-Reihenfolge regression test.
 *
 * Adapter setzen PLC-Signale in TickStage.PRE; Sim-Code liest sie in
 * TickStage.SIM. Wenn die Reihenfolge verdreht wird, sieht SIM den
 * vorherigen Tick-Wert — der Test failt sofort.
 *
 * Test mit dem TestViewer (Phase 0 mock) — die echte fixedUpdate-Integration
 * im RVViewer-Constructor erfordert eine Browser-WebGL-Umgebung.
 */

import { describe, it, expect } from 'vitest';
import { createTestViewer } from './helpers/test-viewer';
import { TickStage } from '../src/core/rv-tick-stages';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { invertedOverlay } from './helpers/signal-overlay-fixture';

describe('Live-override tick order (plan-182 Phase 5)', () => {
  it.each(['', '0042', 'P-0042'])('text written in PRE reaches SIM and POST unchanged: %j', (value) => {
    const viewer = createTestViewer({ withSignals: [{ name: 'Text', value: 'old' }] });
    const seen: unknown[] = [];
    viewer.simLoop.onTick(TickStage.PRE, () => viewer.signalStore!.set('Text', value));
    viewer.simLoop.onTick(TickStage.SIM, () => seen.push(viewer.signalStore!.get('Text')));
    viewer.simLoop.onTick(TickStage.POST, () => seen.push(viewer.signalStore!.get('Text')));
    viewer._tickOnce(0.016);
    expect(seen).toEqual([value, value]);
  });
  it('applies the channel overlay after a PRE controller write and before the SIM consumer (signals rule 5)', () => {
    const viewer = createTestViewer();
    const store = new SignalStore(); store.register('LiveSignal', 'Model/LiveSignal', false, 'PLCOutputBool');
    store.setScenarioFault('LiveSignal', invertedOverlay());
    const writer = store.createWriter('interface:plc', 'interface');
    let effective: unknown;
    viewer.simLoop.onTick(TickStage.PRE, () => writer.set('LiveSignal', true));
    viewer.simLoop.onTick(TickStage.SIM, () => { effective = store.get('LiveSignal'); });
    viewer._tickOnce(0.016);
    expect(store.getRaw('LiveSignal')).toBe(true);
    expect(effective).toBe(false);
  });
  it.each([60, 250])('Signal set in PRE is visible in SIM same tick at %i Hz', hz => {
    const viewer = createTestViewer({ withSignals: [{ name: 'LiveSignal', value: false }] });
    let seenInSim: boolean | undefined;

    viewer.simLoop.onTick(TickStage.PRE, () => {
      // Adapter writes the live signal
      viewer.signalStore!.set('LiveSignal', true);
    });
    viewer.simLoop.onTick(TickStage.SIM, () => {
      seenInSim = viewer.signalStore!.get('LiveSignal') as boolean;
    });

    viewer._tickOnce(1 / hz);
    expect(seenInSim).toBe(true);
  });

  it('Signal set in SIM is visible in POST same tick', () => {
    const viewer = createTestViewer({ withSignals: [{ name: 'SimComputed', value: 0 }] });
    let seenInPost: number | undefined;

    viewer.simLoop.onTick(TickStage.SIM, () => {
      viewer.signalStore!.set('SimComputed', 42);
    });
    viewer.simLoop.onTick(TickStage.POST, () => {
      seenInPost = viewer.signalStore!.get('SimComputed') as number;
    });

    viewer._tickOnce(0.016);
    expect(seenInPost).toBe(42);
  });

  it('TickStage.PRE callbacks run before TickStage.SIM before TickStage.POST', () => {
    const viewer = createTestViewer();
    const order: string[] = [];
    viewer.simLoop.onTick(TickStage.POST, () => order.push('post'));
    viewer.simLoop.onTick(TickStage.PRE,  () => order.push('pre'));
    viewer.simLoop.onTick(TickStage.SIM,  () => order.push('sim'));

    viewer._tickOnce(0.016);
    expect(order).toEqual(['pre', 'sim', 'post']);
  });
});
