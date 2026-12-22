// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RaycastManager } from './rv-raycast-manager';

// Both consumers are lazy. The wrapper's identity survives AAS composing it.
const scopes = new WeakMap<RaycastManager, { skip: boolean }>();
export function installPlannerPickFilter(manager: RaycastManager, filter: (node: Object3D) => boolean): void {
  const prior = manager.getAllowFilter();
  const scope = { skip: false };
  scopes.set(manager, scope);
  // Ordinary planner picks replace the prior filter, as before. Only the scoped
  // robot press restores that prior gate while skipping the planner predicate.
  manager.setAllowFilter(node => scope.skip ? !prior || prior(node) : filter(node));
}

/** R15 amendment 2026-11-29: only a robot path press skips the planner predicate.
 * It evaluates the captured prior filter; predicates composed around this
 * wrapper still run. Ordinary planner picks retain replacement semantics.
 */
export function pickRobotForPath(manager: RaycastManager, e: { clientX: number; clientY: number }) {
  const scope = scopes.get(manager), previous = scope?.skip;
  if (scope) scope.skip = true;
  try { return manager.raycastForRVNodeDetailed(e); }
  finally { if (scope) scope.skip = previous!; }
}
