// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVSensor } from './rv-sensor';
import { isPhysicsOwned } from './rv-mu-owner';
import { isHeldAgainstGrip } from './rv-mu-hold';

type PickMU = RVMovingUnit | InstancedMovingUnit;

/** Build a batch before holding anything: promotion/hold can mutate the transport
 * inventory and load links. Called only by an explicit pick, never by polling. */
export function collectGripCandidates(
  roots: readonly PickMU[], sensor: RVSensor | null, rangeM: number,
  distance: (mu: PickMU) => number, out: PickMU[],
): PickMU[] {
  out.length = 0;
  const seen = new Set<PickMU>();
  const distances = new Map<PickMU, number>();
  sensor?.updateAABB();
  const visit = (mu: PickMU): void => {
    if (seen.has(mu)) return;
    seen.add(mu);
    // Descendants have their own eligibility and bounds, even if a root is
    // outside the volume, held, removed or rejected by the sensor's tag filter.
    if (!mu.isInstanced) for (const load of (mu as RVMovingUnit).loadedMus) visit(load);
    if (mu.markedForRemoval || (!mu.isInstanced && isHeldAgainstGrip(mu as RVMovingUnit))
      || isPhysicsOwned(mu) || (sensor && !sensor.accepts(mu))) return;
    mu.updateAABB();
    const d = distance(mu);
    if (sensor ? !sensor.aabb.overlaps(mu.aabb) : d > rangeM) return;
    distances.set(mu, d);
    out.push(mu);
  };
  for (const mu of roots) visit(mu);
  if (sensor?.occupiedMU) visit(sensor.occupiedMU);
  out.sort((a, b) => distances.get(a)! - distances.get(b)!
    || Number(b === sensor?.occupiedMU) - Number(a === sensor?.occupiedMU)
    || a.id - b.id);
  return out;
}
