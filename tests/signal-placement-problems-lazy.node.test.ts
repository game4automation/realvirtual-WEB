// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';

const bodyPath = '../src/core/engine/rv-signal-placement-problems.body';

async function coldFacade(on: boolean) {
  vi.resetModules();
  vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const load = vi.fn(async () => {
    await ready;
    return {
      reportSignalScopeChange: (path: string) => { events.push(`report:${path}`); },
      clearSignalScopeChange: (path: string) => { events.push(`clear:${path}`); },
    };
  });
  vi.doMock(bodyPath, load);
  const facade = await import('../src/core/engine/rv-signal-placement-problems');
  return { facade, events, load, release };
}

afterEach(() => {
  vi.doUnmock(bodyPath);
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe('placement diagnostics on first use (plan-2713 FIX8)', () => {
  it('does not load the body on import, even with the gate enabled', async () => {
    const { load } = await coldFacade(true);
    expect(load).toHaveBeenCalledTimes(0);
  });

  it('keeps gate-off calls inert, including after the body is prepared', async () => {
    const { facade, load, events, release } = await coldFacade(false);
    facade.reportSignalScopeChange('P/Start', 'P.Start', 'Start');
    facade.clearSignalScopeChange('P/Start');
    expect(load).toHaveBeenCalledTimes(0);
    release();
    await facade.loadPlacementSignalProblems();
    facade.reportSignalScopeChange('P/Start', 'P.Start', 'Start');
    expect(events).toEqual([]);
  });

  it('replays cold calls and withdrawals in order, loads once and then runs synchronously', async () => {
    const { facade, load, events, release } = await coldFacade(true);
    facade.reportSignalScopeChange('P/Start', 'P.Start', 'Start');
    facade.clearSignalScopeChange('P/Start');
    facade.reportSignalScopeChange('Q/Start', 'Q.Start', 'Start');
    const loading = facade.loadPlacementSignalProblems();
    expect(facade.loadPlacementSignalProblems()).toBe(loading);
    expect(events).toEqual([]);
    release();
    await loading;
    expect(events).toEqual(['report:P/Start', 'clear:P/Start', 'report:Q/Start']);
    expect(load).toHaveBeenCalledTimes(1);
    facade.clearSignalScopeChange('Q/Start');
    expect(events).toEqual(['report:P/Start', 'clear:P/Start', 'report:Q/Start', 'clear:Q/Start']);
  });

  it('rechecks the gate before replaying pending calls', async () => {
    const { facade, events, release } = await coldFacade(true);
    facade.reportSignalScopeChange('P/Start', 'P.Start', 'Start');
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    release();
    await facade.loadPlacementSignalProblems();
    expect(events).toEqual([]);
  });
});
