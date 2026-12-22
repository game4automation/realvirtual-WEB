// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-zone-hold-pass.ts — the zone passes of a transport tick (plan-2735).
 *
 * {@link zoneHoldPass} is the zone hold pass — after the logic, BEFORE the
 * drives of the tick; `RVTransportManager.holdPass()` runs it (the
 * ContinuousRunner calls that inside its transport gate). For every owner
 * Hold zone whose activation is not an axis (D3): phase A releases on the
 * falling edge over ALL zones, phase B acquires over ALL zones (D2). A handover
 * between two Hold zones thus happens in one tick, independent of the
 * registration order, while the receiving zone still stands in the pose of the
 * previous tick; a drive the logic started in this tick then carries the held
 * MU instead of being one increment ahead (D1).
 *
 * Idempotent per tick: `RVTransportManager.update()` runs the pass itself when
 * nothing called it before the drives (direct callers: tests, paths without
 * ContinuousRunner, D4) and clears the manager's flag at its end. The flag
 * deliberately does not hang on the manager's `_tickId`, which only counts up
 * inside `update()`. The pass first indexes MUs that joined since the last
 * grid update.
 *
 * {@link zoneBeginTick} is tick part 1 of every zone (plan-521 §2.4) inside
 * `update()`, two-phase over all zones as well: every release first, then
 * every acquire — no dependence on the registration order. Zones that ran in
 * the hold pass re-read activation here. If the drives changed the signal
 * level, that is a new edge in the transport slot (plan-2735 D7).
 */

import type { RVMovingUnit } from './rv-mu';
import type { RVZone, ZoneHost } from './rv-zone';

/** MUs released in the current release phase — module scratch, empty between calls. */
const released: RVMovingUnit[] = [];

/** Zone hold pass before the drives (see the file header). */
export function zoneHoldPass(zones: ReadonlySet<RVZone>, host: ZoneHost): void {
  for (const zone of zones) if (zone.inHoldPass) zone.holdRelease(host, released);
  for (const zone of zones) if (zone.inHoldPass) zone.holdAcquire(host, released);
  released.length = 0;
}

/** Tick part 1 of every zone, release phase over all, then acquire phase over all.
 *  `recheck`: MUs joined since the hold pass, hold-pass zones look again (review finding 1). */
export function zoneBeginTick(zones: ReadonlySet<RVZone>, host: ZoneHost, recheck = false): void {
  for (const zone of zones) zone.beginTickRelease(host, released);
  for (const zone of zones) zone.beginTickAcquire(host, released, recheck);
  released.length = 0;
}
