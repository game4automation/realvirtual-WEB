// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { loadMu, unloadMu, type MULoadHost } from '../src/core/engine/rv-mu-load';
import { capturePreplacedState } from '../src/core/engine/rv-preplaced-state';
import { classifiedScene, muOf, palletRow } from './_mu-preplaced-fixture';

function movingUnit(): RVMovingUnit {
  return new RVMovingUnit(new Object3D(), 'test', new Vector3(0.5, 0.5, 0.5));
}

describe('MU dormant notifications (plan-2714 P0)', () => {
  it.each([false, true])('follows loadMu/unloadMu with host=%s', (withHost) => {
    const load = movingUnit(); const carrier = movingUnit();
    const active = new Set([load, carrier]);
    const host: MULoadHost | undefined = withHost ? {
      deactivateMU: vi.fn((mu) => { active.delete(mu); }),
      activateMU: vi.fn((mu) => { active.add(mu); }),
    } : undefined;
    const changes: boolean[] = [];
    load.onDormantChange((dormant) => {
      expect(load.dormant).toBe(dormant);
      expect(load.loadedOn !== null).toBe(dormant);
      changes.push(dormant);
    });
    expect(load.loadedOn).toBeNull();
    expect(load.dormant).toBe(false);
    expect(changes).toEqual([]);
    expect(loadMu(load, carrier, host)).toBe(true);
    expect(load.loadedOn).toBe(carrier);
    expect(carrier.loadedMus).toEqual([load]);
    expect(changes).toEqual([true]);
    expect(loadMu(load, carrier, host)).toBe(true); // Same carrier is a no-op.
    expect(changes).toEqual([true]);
    if (host) expect(active.has(load)).toBe(false);
    unloadMu(load, host);
    expect(load.loadedOn).toBeNull();
    expect(carrier.loadedMus).toEqual([]);
    expect(load.dormant).toBe(false);
    expect(changes).toEqual([true, false]);
    unloadMu(load, host);
    expect(changes).toEqual([true, false]);
    if (host) {
      expect(active.has(load)).toBe(true);
      expect(host.deactivateMU).toHaveBeenCalledTimes(1);
      expect(host.activateMU).toHaveBeenCalledTimes(1);
    }
  });

  it('preserves direct loadedOn reads/writes and emits only null/non-null transitions', () => {
    const load = movingUnit(); const a = movingUnit(); const b = movingUnit();
    const listener = vi.fn();
    load.onDormantChange(listener);
    load.loadedOn = null;
    expect(listener).not.toHaveBeenCalled();
    load.loadedOn = a;
    load.loadedOn = a;
    load.loadedOn = b;
    expect(load.loadedOn).toBe(b);
    expect(load.dormant).toBe(true);
    expect(listener.mock.calls).toEqual([[true]]);
    load.loadedOn = null;
    load.loadedOn = null;
    expect(listener.mock.calls).toEqual([[true], [false]]);
    // The accessor still works without a listener (the physics/bag load paths use loadMu).
    const unobserved = movingUnit();
    unobserved.loadedOn = a;
    expect(unobserved.dormant).toBe(true);
    unobserved.loadedOn = b;
    expect(unobserved.loadedOn).toBe(b);
    unobserved.loadedOn = null;
    expect(unobserved.dormant).toBe(false);
  });

  it('reports both loaded and free snapshot restores through capturePreplacedState', () => {
    const row = palletRow(1, 1);
    const { tm } = classifiedScene(row.root);
    const carrier = muOf(tm, row.pallets[0]);
    const load = muOf(tm, row.parts[0][0]);
    // Classification only registers preplaced MUs; establish the snapshot's load explicitly.
    expect(loadMu(load, carrier, tm)).toBe(true);
    expect(load.loadedOn).toBe(carrier);
    expect(load.dormant).toBe(true);
    const restoreLoaded = capturePreplacedState(tm);
    const listener = vi.fn();
    load.onDormantChange(listener);
    unloadMu(load, tm);
    expect(load.dormant).toBe(false);
    restoreLoaded();
    expect(load.loadedOn).toBe(carrier);
    expect(tm.hasMU(load)).toBe(false);
    expect(carrier.loadedMus).toEqual([load]);
    restoreLoaded(); // Replaying the same snapshot changes no dormant state.
    expect(listener.mock.calls).toEqual([[false], [true]]);

    unloadMu(load, tm);
    const restoreFree = capturePreplacedState(tm);
    expect(loadMu(load, carrier, tm)).toBe(true);
    restoreFree();
    restoreFree(); // Replaying the free snapshot must not emit another wake-up.
    expect(load.loadedOn).toBeNull();
    expect(load.dormant).toBe(false);
    expect(tm.hasMU(load)).toBe(true);
    expect(carrier.loadedMus).toEqual([]);
    expect(listener.mock.calls).toEqual([[false], [true], [false], [true], [false]]);
  });

  it('unsubscribes independently and releases every remaining listener at dispose', () => {
    const load = movingUnit(); const carrier = movingUnit();
    const first = vi.fn(); const second = vi.fn();
    const offFirst = load.onDormantChange(first);
    const offSecond = load.onDormantChange(second);
    load.loadedOn = carrier;
    offFirst(); offFirst();
    load.loadedOn = null;
    expect(first.mock.calls).toEqual([[true]]);
    expect(second.mock.calls).toEqual([[true], [false]]);
    load.loadedOn = carrier;
    load.dispose();
    // Existing dispose semantics retain the carrier link; no synthetic wake-up.
    expect(load.loadedOn).toBe(carrier);
    expect(load.dormant).toBe(true);
    load.loadedOn = null;
    load.loadedOn = carrier;
    expect(first.mock.calls).toEqual([[true]]);
    expect(second.mock.calls).toEqual([[true], [false], [true]]);
    offSecond(); offSecond(); load.dispose();
  });
});
