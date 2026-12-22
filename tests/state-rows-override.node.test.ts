// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-972 glue: every row of `registerStateRow` (a plain node, no material-flow component) is an override
 * target of the state override registry — `getStateOverrideApi(viewer).set(node, 'Working', src)` (and so the
 * ST call SET_STATE) lands in the row.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { StatisticsManager } from '../src/core/material-flow/rv-statistics-manager';
import { ensureStateOverrides, getStateOverrideApi, STATE_UNKNOWN_CODE } from '../src/core/material-flow/rv-state-override';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

beforeEach(() => clearAllProblems());
afterEach(() => clearAllProblems());

function world() {
  const clock = { t: 0 };
  const node = new Object3D(); node.name = 'Delta1';
  const viewer: any = { registry: { getPathForNode: (n: Object3D) => (n === node ? 'Line/Delta1' : null) } };
  const mgr = new StatisticsManager(() => clock.t, (n) => viewer.registry.getPathForNode(n) ?? n.name, () => ensureStateOverrides(viewer));
  const api = getStateOverrideApi(viewer)!;
  return { clock, node, mgr, api };
}

describe('state rows are override targets', () => {
  it('set(node, Failure) for 10 s books 10 s Failure in the row of a plain node', () => {
    const { clock, node, mgr, api } = world();
    const row = mgr.registerStateRow(node, 'robot');
    row.setState('Working');
    clock.t = 5;
    expect(api.set(node, 'Failure', 'test')).toEqual({ ok: true });
    clock.t = 15;
    expect(api.clear(node, 'test')).toEqual({ ok: true });
    clock.t = 20;
    const snap = row.stats.getSnapshot();
    expect(snap.states.Failure.duration).toBeCloseTo(10);
    expect(snap.states.Working.duration).toBeCloseTo(10); // 5 s before + 5 s after the override
  });

  it('the override wins over setState of the handle; clearing falls back to the reported state', () => {
    const { clock, node, mgr, api } = world();
    const row = mgr.registerStateRow(node, 'robot');
    api.set(node, 'failure', 'test'); // core names resolve case-insensitively
    clock.t = 4;
    row.setState('Working');
    expect(row.stats.state).toBe('Failure');
    api.clear(node, 'test');
    expect(row.stats.state).toBe('Working');
  });

  it('an unknown state name is refused with a Problem and never booked', () => {
    const { node, mgr, api } = world();
    const row = mgr.registerStateRow(node, 'robot');
    const r = api.set(node, 'Exploding', 'test');
    expect(r.ok).toBe(false);
    expect(getProblems().some((p) => p.id.startsWith(`${STATE_UNKNOWN_CODE}:Line/Delta1:Exploding`))).toBe(true);
    expect(row.stats.getSnapshot().states.Exploding).toBeUndefined();
  });

  it('a simulation reset (resetAll) releases the override; dispose removes the target', () => {
    const { clock, node, mgr, api } = world();
    const row = mgr.registerStateRow(node, 'robot');
    row.setState('Working');
    api.set(node, 'Failure', 'test');
    clock.t = 3;
    mgr.resetAll();
    expect(row.stats.override).toBeNull();
    expect(row.stats.state).toBe('Working');
    row.dispose();
    expect(api.set(node, 'Failure', 'test').ok).toBe(false);
  });
});
