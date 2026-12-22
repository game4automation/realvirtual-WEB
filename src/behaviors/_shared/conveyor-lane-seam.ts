// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * conveyor-lane-seam.ts — how `Conveyor.ts` reaches its DES accumulation lane.
 *
 * The lane (`conveyor-lane.ts`) is DES-only: its functions run in the `des` hooks, in the
 * runner's `capacity` call and behind a parked part, never in the continuous simulation. So it
 * loads with the DES runner (`_shared/des-bodies.ts`) and plugs itself in here; the behaviour,
 * which is start-up code, imports this holder and the lane's types only.
 */

export type ConveyorLane = Pick<typeof import('./conveyor-lane'),
  'conveyorSlots' | 'laneAccept' | 'laneActive' | 'laneAdvance'
  | 'laneArrival' | 'laneHasRoom' | 'laneRemove' | 'parkInOrder' | 'parkedHead'>;

let lane: ConveyorLane | null = null;

/** Called by `conveyor-lane.ts` at its module load. */
export function installConveyorLane(impl: ConveyorLane): void { lane = impl; }

/** The lane; it exists once the DES runner is loaded, and only a DES run asks for it. */
export function conveyorLane(): ConveyorLane {
  if (!lane) throw new Error('Conveyor: the DES lane is not loaded (it loads with the DES runner)');
  return lane;
}
