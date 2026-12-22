// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { clearDeferredPlacement, getAssetReference } from './rv-asset-reference';
import { RV_PLACEMENT_DISABLED_KEY } from './rv-authored-keys';
import type { DeferredPlacementEntry, DeferredPlacementHooks } from './rv-placement-instancer';
import { PlacementLoad } from './rv-placement-load';
export type { RoutedOverride } from './rv-placement-switch';

/**
 * userData flag of a reference node between `materializeDeferred` (deferred
 * mark consumed) and its marker stamp — keeps it a signal-scope root in that
 * window (plan-612 #149, read inline by `rv-instance-scope.ts`).
 */
export const PLACEMENT_PENDING_KEY = '_rvPlacementPending';

/** Shared refusal for switch callers: embedded provenance does not own placement content. */
export function placementSwitchRefusal(node: Object3D): 'placement-embedded-not-switchable' | null {
  return getAssetReference(node)?.embedded === true ? 'placement-embedded-not-switchable' : null;
}

/** The standalone nested scan uses the same default and runtime mark as the instancer. */
export function referenceEnabled(node: Object3D): boolean {
  const ref = getAssetReference(node);
  return ref?.embedded === true || (ref?.enabled !== false && node.userData[RV_PLACEMENT_DISABLED_KEY] !== true);
}

export function markPlacementEnabled(node: Object3D, enabled: boolean): void {
  if (enabled) delete node.userData[RV_PLACEMENT_DISABLED_KEY];
  else node.userData[RV_PLACEMENT_DISABLED_KEY] = true;
}

/** Load-time effective switch; coordination and occurrence snapshots load only on a switch. */
export class PlacementEnabled extends PlacementLoad {
  _epoch = 0;
  private _waiting = 0;
  get switching(): boolean { return this._waiting > 0 || this.runtime?.switching === true; }
  notifyBuildsReady(): void { this.runtime?.notifyBuildsReady(); }

  /** Mark only runtime instances; keep the reference and its authored overrides intact. */
  skipDisabled(entry: DeferredPlacementEntry): boolean {
    this.remember(entry);
    if (this.enabledOf(entry, true)) {
      markPlacementEnabled(entry.node, true);
      return false;
    }
    markPlacementEnabled(entry.node, false);
    clearDeferredPlacement(entry.node);
    delete entry.node.userData[PLACEMENT_PENDING_KEY];
    this.owner._flushRouted(entry.occurrence, 'placement-disabled');
    return true;
  }

  /**
   * A queued entry may wait behind another asset or an asynchronous resolver.
   * Recheck after waits as well: a changed transaction target owes no missing
   * hook or budget charge. Each returning branch removes its one load count.
   */
  skipCounted(entry: DeferredPlacementEntry): boolean {
    if (!this.skipDisabled(entry)) return false;
    this.uncount(entry);
    return true;
  }

  /** Importing the lifecycle is itself busy work, so scene-ready cannot overtake it. */
  async request(entry: DeferredPlacementEntry, enabled: boolean, hooks?: DeferredPlacementHooks): Promise<readonly Object3D[]> {
    const epoch = this._epoch;
    this._waiting++;
    this.owner._notifyIdle();
    try {
      const { PlacementSwitchLifecycle } = await import('./rv-placement-switch');
      if (epoch !== this._epoch) return [];
      this.runtime ??= new PlacementSwitchLifecycle(this);
      return await this.runtime.request(entry, enabled, hooks);
    } finally {
      if (epoch === this._epoch) { this._waiting--; this.owner._notifyIdle(); }
    }
  }

  clear(): void {
    this._epoch++; this._waiting = 0; this._enabledAssignments = null;
    super.clear();
  }
}
