// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** registerStateRow: rows for plain nodes (no material-flow component), plus the hub section availability. */
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { StatisticsManager } from '../src/core/material-flow/rv-statistics-manager';
import { StatsRegistry } from '../src/core/stats/rv-stats-registry';
import { StatsHubPlugin } from '../src/core/stats/stats-hub-plugin';

function setup() {
  let t = 0;
  const mgr = new StatisticsManager(() => t, (n) => `Line/${n.name}`);
  const node = (name: string) => { const o = new Object3D(); o.name = name; return o; };
  return { mgr, node, advance: (dt: number) => { t += dt; } };
}

describe('StatisticsManager.registerStateRow', () => {
  it('books setState durations with the injected clock under the node path', () => {
    const { mgr, node, advance } = setup();
    const row = mgr.registerStateRow(node('Robot1'), 'robot');
    row.setState('Working'); advance(10);
    row.setState('Idle'); advance(5);
    const snap = mgr.get('Line/Robot1')!.getSnapshot();
    expect(snap.states.Working.duration).toBeCloseTo(10);
    expect(snap.states.Idle.duration).toBeCloseTo(5);
    expect(mgr.kindOf('Line/Robot1')).toBe('robot');
    expect(row.stats).toBe(mgr.get('Line/Robot1'));
  });

  it('a second registration for the same node returns the existing row', () => {
    const { mgr, node } = setup();
    const n = node('Robot1');
    const a = mgr.registerStateRow(n, 'robot');
    const b = mgr.registerStateRow(n, 'other');
    expect(b).toBe(a);
    expect(mgr.size).toBe(1);
    expect(mgr.kindOf('Line/Robot1')).toBe('robot');
  });

  it('dispose removes the row, is idempotent and does not remove a newer row', () => {
    const { mgr, node } = setup();
    const n = node('Robot1');
    const a = mgr.registerStateRow(n, 'robot');
    a.dispose(); a.dispose();
    expect(mgr.size).toBe(0);
    const b = mgr.registerStateRow(n, 'robot');
    a.dispose();
    expect(mgr.get('Line/Robot1')).toBe(b.stats);
  });

  it('onRowsChanged fires on add and remove and can be unsubscribed', () => {
    const { mgr, node } = setup();
    let calls = 0;
    const off = mgr.onRowsChanged(() => { calls++; });
    const row = mgr.registerStateRow(node('R'), 'robot');
    expect(calls).toBe(1);
    row.dispose();
    expect(calls).toBe(2);
    off();
    mgr.registerStateRow(node('R2'), 'robot');
    expect(calls).toBe(2);
  });
});

describe('StatsHubPlugin Components section availability', () => {
  function plugged(mode: string | null) {
    const { mgr, node } = setup();
    const kernel = { mode };
    const viewer: any = {
      statisticsManager: mgr, stats: new StatsRegistry(), simulationKernel: mode ? kernel : null,
      on: () => () => {},
    };
    const plugin = new StatsHubPlugin();
    plugin.init(viewer);
    return { viewer, mgr, node, plugin, kernel };
  }
  it('is hidden without rows, shown with rows, hidden while a DES runner is active', () => {
    const { viewer, mgr, node, kernel } = plugged('continuous');
    expect(viewer.stats.list()[0].isAvailable()).toBe(false);
    mgr.registerStateRow(node('R'), 'robot');
    expect(viewer.stats.list()[0].isAvailable()).toBe(true);
    kernel.mode = 'des';
    expect(viewer.stats.list()[0].isAvailable()).toBe(false);
  });
  it('dispose unregisters the section', () => {
    const { viewer, plugin } = plugged('continuous');
    plugin.dispose();
    expect(viewer.stats.list()).toEqual([]);
  });
});
