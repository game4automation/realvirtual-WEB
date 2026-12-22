// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetCycleOwners } from '../../src/plugins/des/rv-des-core-takt';
import { cycleRunnerFixture } from './cycle-runner-fixture';

afterEach(() => vi.restoreAllMocks());

describe('cycle participant reset', () => {
  for (const path of ['direct', 'viewer'] as const) {
    it(`${path} reset resets participants exactly once before reapplying inputs`, () => {
      const events: string[] = [];
      const reapplyAll = (): void => { events.push('reapply'); };
      const w = cycleRunnerFixture({ host: { signalReapply: { reapplyAll } } });
      const reset = vi.fn(() => { events.push('reset'); });
      w.runner.simEvents.registerCycleParticipant('motion', 0, {
        step: () => {}, alive: () => false, reset,
      });
      w.start();
      events.length = 0;
      for (let count = 1; count <= 2; count++) {
        if (path === 'viewer') {
          // Node fixture has no RVViewer. Emulate ViewerSimulation.reset's
          // executor call under inViewerReset and its subsequent final reapplyAll.
          const host = w.host as typeof w.host & { inViewerReset?: boolean };
          host.inViewerReset = true;
          try { w.runner.reset(); }
          finally { host.inViewerReset = false; }
          reapplyAll();
        } else w.runner.reset();
        expect(reset).toHaveBeenCalledTimes(count);
        expect(events).toEqual(Array.from({ length: count }, () => ['reset', 'reapply']).flat());
      }
    });
  }

  it('isolates failures, skips participants without reset, and uses cycle order', () => {
    const events: string[] = [];
    const w = cycleRunnerFixture({ host: { signalReapply: { reapplyAll: () => { events.push('reapply'); } } } });
    const step = vi.fn();
    const alive = vi.fn(() => false);
    w.runner.simEvents.registerCycleParticipant('legacy', 0, { step, alive });
    w.runner.simEvents.registerCycleParticipant('last', 20, {
      step, alive, reset: () => { events.push('last'); },
    });
    const error = new Error('reset failed');
    w.runner.simEvents.registerCycleParticipant('first', -1, {
      step, alive, reset: () => { events.push('first'); throw error; },
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    w.start();
    events.length = 0;
    step.mockClear();
    w.runner.reset();
    expect(events).toEqual(['first', 'last', 'reapply']);
    expect(step).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith("[CycleController] reset of 'first' failed:", error);
  });

  it('supports a host reset directly and a host without the optional hook', () => {
    const events: string[] = [];
    const w = cycleRunnerFixture({ host: {
      signalReapply: { reapplyAll: () => { events.push('reapply'); } },
    } });
    w.runner.simEvents.registerCycleParticipant('motion', 0, {
      step: () => {}, alive: () => false, reset: () => { events.push('reset'); },
    });
    w.start();
    events.length = 0;
    resetCycleOwners(w.core!.desHost, () => true);
    expect(events).toEqual(['reset', 'reapply']);
    w.runner.dispose();
    expect(w.core!.desHost.resetCycleParticipants).toBeUndefined();
    events.length = 0;
    resetCycleOwners(w.core!.desHost, () => true);
    expect(events).toEqual(['reapply']);
  });

  it('allows reset before the cycle controller exists', () => {
    const w = cycleRunnerFixture();
    expect(() => w.core!.desHost.resetCycleParticipants?.()).not.toThrow();
    expect(() => w.runner.reset()).not.toThrow();
  });
});
