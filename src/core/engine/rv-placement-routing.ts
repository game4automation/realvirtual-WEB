// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Load-time routed override verdicts; authored values remain in the document. */
import type { OrphanReason } from './rv-asset-reference';
import type { DeferredPlacementEntry, PlacementInstancer } from './rv-placement-instancer';
import type { RoutedOverride } from './rv-placement-switch';
import { reportOverrideOrphaned } from '../hmi/problems-store';

export class PlacementRouting {
  constructor(readonly owner: PlacementInstancer, readonly enabledOf: (entry: DeferredPlacementEntry) => boolean) {}
  /**
   * Flush the overrides routed into `occurrence` and everything below it with
   * `reason` — the nested placement failed to load, was capped or refused.
   */
  flushRouted(occurrence: string, reason: OrphanReason): void {
    for (const [target, list] of [...this.owner._routed]) {
      if (target !== occurrence && !target.startsWith(occurrence + '/')) continue;
      this.owner._routed.delete(target);
      for (const e of list) this._reportRouted(e, reason);
    }
  }

  /** The orphan verdict (F13): no placement is pending, a routed override without a live target is missing. */
  settleRouted(isLive: (target: string) => boolean): void {
    for (const [target, list] of [...this.owner._routed]) {
      if (isLive(target)) continue;
      if ([...this.owner._deferredEntries.values()].some(s => (target === s.occurrence || target.startsWith(s.occurrence + '/')) && !this.enabledOf(s))) {
        this.owner._routed.delete(target);
        continue;
      }
      this.owner._routed.delete(target);
      for (const e of list) this._reportRouted(e, 'missing');
    }
  }

  private _reportRouted(e: RoutedOverride, reason: OrphanReason): void {
    // Disabled placements retain authored overrides for a later build, without an orphaned Problems entry.
    if (reason === 'placement-disabled') return;
    const patch = Object.values(e.overrides.byAddress ?? {})[0] ?? Object.values(e.overrides.legacyByPath ?? {})[0] ?? {};
    reportOverrideOrphaned({
      nodePath: e.source.nodePath, label: e.source.label, assetId: e.source.assetId,
      addressing: e.source.addressing, key: e.source.key, componentTypes: Object.keys(patch), reason,
    });
  }

  /** How many overrides wait for a nested occurrence (diagnostics, tests). */
  get routedOverrideCount(): number {
    let n = 0;
    for (const list of this.owner._routed.values()) n += list.length;
    return n;
  }

}
