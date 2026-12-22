// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-swept-aabb.ts — the shared swept-AABB contact kernel (plan-521 Phase 2,
 * plan-2325 Phase 1).
 *
 * `sweptClamp` was extracted verbatim from `RVTransportStopper.clampTravel()` so
 * the stopper and the `Zone` Block effect run ONE contact rule. Behaviour is
 * unchanged:
 *
 *  - an empty obstacle never clamps;
 *  - a part that already overlaps the obstacle may move out (a lowered stopper
 *    must not trap a part that was inside it when it came down);
 *  - a new contact stops the part just short of penetration (0.1 mm), without
 *    tunnelling through the obstacle on long timesteps.
 *
 * The push kernels of a PUSHING stopper (`TransportStopper.Push`) run the same
 * slab interval ({@link sweepInterval}); they live with the push step in the
 * lazily loaded `rv-stopper-push.ts`, so a model without pushing stoppers does
 * not load them.
 */

import type { Box3, Vector3 } from 'three';
import type { AABB } from './rv-aabb';

const AXES = ['x', 'y', 'z'] as const;

/** Box shape the kernels read — `three.Box3` and the engine `AABB` both fit. */
export interface MinMax { readonly min: Vector3; readonly max: Vector3 }

/** Result of {@link sweepInterval}: `[enter, leave]` in units of travel (overwritten by every call). */
export const sweepIntervalOut = new Float64Array(2);
const _interval = sweepIntervalOut;

/**
 * Slab interval of the box `moving` translating along the unit vector
 * `direction` against the static box `target`: writes the travel at which the
 * two boxes start (`_interval[0]`) and stop (`_interval[1]`) overlapping.
 * Returns false when they are separated on an axis without motion. The ONE slab
 * loop of the kernels below.
 */
export function sweepInterval(
  target: MinMax, moving: MinMax, direction: Vector3, axes: readonly ('x' | 'y' | 'z')[],
): boolean {
  let enter = -Infinity, leave = Infinity;
  for (const axis of axes) {
    const d = direction[axis];
    if (Math.abs(d) < 1e-9) {
      if (moving.max[axis] <= target.min[axis] || moving.min[axis] >= target.max[axis]) return false;
      continue;
    }
    const a = (target.min[axis] - moving.max[axis]) / d;
    const b = (target.max[axis] - moving.min[axis]) / d;
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
  }
  _interval[0] = enter;
  _interval[1] = leave;
  return true;
}

/**
 * Swept AABB contact of `mu` moving `distance` (metres) along the unit vector
 * `direction` against the static world box `bounds`. Returns the allowed travel
 * (≤ `distance`).
 */
export function sweptClamp(bounds: Box3, mu: AABB, direction: Vector3, distance: number): number {
  if (bounds.isEmpty()) return distance;
  if (!sweepInterval(bounds, mu, direction, AXES)) return distance;
  const enter = _interval[0], leave = _interval[1];
  // Existing overlap may move out; a lowered stopper must not trap a part
  // that was already inside it. New contacts stop just short of penetration.
  if (leave < enter || enter < -1e-7 || enter > distance) return distance;
  return Math.max(0, enter - 1e-4);
}
