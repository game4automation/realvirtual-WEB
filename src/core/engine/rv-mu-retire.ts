// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createMUDissolve } from './rv-mu-dissolve';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVTransportManager } from './rv-transport-manager';

/**
 * MU retirement (`Sink.Dissolve`): a consumed clone MU stays on screen as a burn dissolve
 * for `retireFadeSec`, then its node leaves the scene. The transport manager has already
 * done every logical cleanup (counted, out of `mus`, grid, sensors, grips); this list only
 * advances the picture. Visual only — nothing here reads or writes simulation state.
 */
export class MURetirer {
  private readonly _list: { mu: RVMovingUnit; elapsed: number; duration: number }[] = [];

  /**
   * `Dissolve`: ask the manager to keep the consumed MU's picture for
   * `fade` seconds. Only a clone has materials to burn, so an
   * instanced MU is promoted first (same engine id, no spawn, no consume). Without
   * the effect (no clone path) the MU is returned unchanged and deleted at once.
   */
  prepare(tm: RVTransportManager, mu: RVMovingUnit | InstancedMovingUnit, fade: number): RVMovingUnit | InstancedMovingUnit {
    const clone = mu.isInstanced ? tm.promoteInstancedMU(mu as InstancedMovingUnit) : (mu as RVMovingUnit);
    if (!clone) return mu;
    clone.retireFadeSec = fade;
    return clone;
  }

  /** Number of consumed MUs still dissolving. */
  get count(): number { return this._list.length; }

  /**
   * Start the dissolve for `mu`; false when it is to be disposed at once (no fade requested,
   * instanced, effects off, already detached).
   */
  begin(mu: RVMovingUnit | InstancedMovingUnit, effectsOn: boolean, isWebGPU: boolean): boolean {
    const fade = mu.retireFadeSec ?? 0;
    mu.retireFadeSec = undefined;
    if (!(fade > 0) || mu.isInstanced || !effectsOn || !mu.node.parent) return false;
    const m = mu as RVMovingUnit;
    m.dissolve?.dispose();
    m.grow?.dispose();
    m.grow = null;
    m.updateAABB();
    m.dissolve = createMUDissolve(m.node, m.aabb.min.y, m.aabb.max.y, isWebGPU);
    m.dissolve.setProgress(0);
    // Not selectable any more (the planner's pick looks these up on the node).
    delete m.node.userData._muSelectable;
    delete m.node.userData._muRef;
    this._list.push({ mu: m, elapsed: 0, duration: fade });
    return true;
  }

  /** Advance every dissolve by `dt` seconds; returns true while any is still burning. */
  advance(dt: number): boolean {
    const list = this._list;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      r.elapsed += dt;
      const p = r.elapsed / r.duration;
      if (p >= 1) {
        r.mu.dispose(); // restores + frees the burn materials, detaches the node
        list[i] = list[list.length - 1];
        list.pop();
      } else {
        r.mu.dissolve?.setProgress(p);
      }
    }
    return list.length > 0;
  }

  /** Drop everything at once (simulation reset, model unload). */
  clear(): void {
    for (const r of this._list) r.mu.dispose();
    this._list.length = 0;
  }
}
