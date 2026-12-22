// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Browser integration of the real viewer's model-step seams; no renderer or worker timing. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { RVViewer } from '../src/core/rv-viewer';
import { EventEmitter } from '../src/core/rv-events';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { wireSimRealtime, type RealtimeBinding } from '../src/core/engine/rv-sim-realtime';
import { getActiveSignalReapplyRegistry, setActiveSignalReapplyRegistry, SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { applyConnectPerformanceFromHealth, resetConnectPerformance } from '../src/core/hmi/connect-performance';
import { resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

vi.mock('../src/core/hmi/connect-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-store')>();
  return { ...actual, getConnectSnapshot: () => ({ ...actual.getConnectSnapshot(), state: 'connected', gatewayUnreachable: false }) };
});

afterEach(() => { resetConnectPerformance(); resetConnectDocumentLease(); resetProblemsForTests(); });

describe('Realtime model load and reset seams', () => {
  it('preserves the authored rate under the overlay, in placement diagnostics and after returning to High', () => {
    resetConnectDocumentLease();
    applyConnectPerformanceFromHealth('Realtime');
    const root = new Group();
    root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 100 } };
    const placement = new Group();
    placement.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 100 } };
    root.add(placement);
    const events = new EventEmitter();
    const loop = new SimulationLoop();
    loop.setClockSource({ running: false, state: 'stopped', start() {}, stop() {}, dispose() {} });
    const reapply = new SignalReapplyRegistry();
    const inputSetter = vi.fn();
    reapply.register('input', inputSetter);
    const previousRegistry = getActiveSignalReapplyRegistry();
    setActiveSignalReapplyRegistry(reapply);
    const host = {
      loop, currentModel: root, currentModelRoot: root, signalReapply: reapply,
      on: events.on.bind(events), _simRealtime: null as RealtimeBinding | null,
    };
    host._simRealtime = wireSimRealtime(host, () => true);
    const apply = () => (RVViewer.prototype as unknown as { _applyModelSimStep(this: unknown): void })._applyModelSimStep.call(host);
    const report = () => (RVViewer.prototype as unknown as { _reportPlacementSimSteps(this: unknown): void })._reportPlacementSimSteps.call(host);
    try {
      apply(); events.emit('model-loaded', undefined);
      expect(loop.fixedTimeStepHz).toBe(250);
      expect(host._simRealtime.modelHz).toBe(100);
      apply(); // reset applies the model rate again; it must not erase the overlay
      expect(loop.fixedTimeStepHz).toBe(250);
      report();
      expect(getProblems().filter(p => p.code === 'sim-step-placement-ignored')).toEqual([]);
      applyConnectPerformanceFromHealth('High');
      expect(loop.fixedTimeStepHz).toBe(100);
      expect(inputSetter).not.toHaveBeenCalled();
      root.userData.realvirtual.SceneSettings.fixedTimeStepHz = 500;
      apply();
      applyConnectPerformanceFromHealth('Realtime');
      expect(loop.fixedTimeStepHz).toBe(500);
      expect(loop.clockPrimaryController!.fallbackHz).toBe(500);
    } finally { host._simRealtime.dispose(); setActiveSignalReapplyRegistry(previousRegistry); }
  });
});
