// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { isReleased } from '../rv-release-gate';
import { INSTANCE_SCOPE_TYPE, instanceScope, placementScopeNode, scopeSignalName } from './rv-instance-scope';

/**
 * Placement context for authored signals (plan-2713 F14), including integrated
 * placements. An ordinary InstanceScope marker alone does not localise them.
 * Kept separate from placementScopeNode so legacy rename/collision rules stay
 * unchanged. Callers apply the release gate before changing runtime behaviour.
 */
export function signalPlacementScopeNode(node: Object3D): Object3D | null {
  const placement = placementScopeNode(node);
  for (let cur: Object3D | null = node; cur && cur !== placement; cur = cur.parent) {
    const rv = cur.userData?.realvirtual as Record<string, unknown> | undefined;
    const marker = rv?.[INSTANCE_SCOPE_TYPE] as Record<string, unknown> | undefined;
    // INTEGRATED_REFERENCE_TYPE from rv-reference-integrate.ts. Read the stored
    // key here to keep integration machinery out of this binding-time helper.
    if (marker && typeof marker === 'object' && marker._enabled !== false
      && rv?.IntegratedReference && typeof rv.IntegratedReference === 'object') return cur;
  }
  return placement;
}

/**
 * Script/panel access side of the name matrix (plan-2713 F16).
 * With signals.placementLocal: /X -> X; X in a placement (including an
 * integrated one) -> Scope.X; otherwise X. Never probes the store or falls
 * back to a global name. With the gate closed the input is returned verbatim,
 * including a leading slash. Resolve when binding, then reuse the key.
 */
export function resolveSignalAccessName(node: Object3D, name: string): string {
  if (!isReleased('signals.placementLocal')) return name;
  return scopeSignalName(signalPlacementScopeNode(node) ? instanceScope(node) : '', name);
}
