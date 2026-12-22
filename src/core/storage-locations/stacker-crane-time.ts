// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stacker-crane-time.ts -- pure cycle-time model of a stacker crane (plan-2475; cycle-time model from the plan-2436 spike).
 *
 * No Three.js, no DES core: plain numbers in, plain numbers out. Units: mm, mm/s, mm/s², s.
 *
 * Model:
 * - Two axes move at the same time: travel (x, along the aisle) and lift (z, vertical).
 * - Each axis follows a symmetric trapezoidal velocity profile (accelerate, constant, brake);
 *   a short move that never reaches the axis speed is a triangle (accelerate, brake).
 * - A move section between two arbitrary positions lasts max(travel time, lift time); the
 *   shorter axis stops early.
 * - Every pick and every put costs one fork time (fork out, lift/lower, fork back).
 * - Single cycle store:    pick@handover -> section(handover->bin) -> put@bin -> section(bin->handover)
 * - Single cycle retrieve: section(handover->bin) -> pick@bin -> section(bin->handover) -> put@handover
 * - Double cycle:          pick@handover -> section(handover->A) -> put@A -> section(A->B) -> pick@B
 *                          -> section(B->handover) -> put@handover
 */

/** Position of the load handling device, in mm. */
export interface CranePosition {
  x: number; //!< travel axis, mm
  z: number; //!< lift axis, mm
}

/** Kinematic limits of one axis. */
export interface AxisLimits {
  speed: number; //!< mm/s, > 0
  acceleration: number; //!< mm/s², > 0 (deceleration is assumed equal)
}

/** Grid and kinematics of a stacker crane (mirrors the planned StackerCrane properties). */
export interface StackerCraneGeometry {
  columns: number;
  levels: number;
  columnPitch: number; //!< mm
  levelPitch: number; //!< mm
  firstColumnOffset: number; //!< mm, x of column 0 relative to the handover point
  firstLevelOffset: number; //!< mm, z of level 0 relative to the handover point
  handover: CranePosition; //!< mm, the I/O (handover) point
  travel: AxisLimits;
  lift: AxisLimits;
  forkTime: number; //!< s per pick and per put
}

/** Profile of one axis inside one section. */
export interface AxisProfile {
  distance: number; //!< mm, absolute
  direction: -1 | 0 | 1;
  tAccel: number; //!< s
  tConst: number; //!< s
  tBrake: number; //!< s
  peakSpeed: number; //!< mm/s reached (== speed for a trapezoid, lower for a triangle)
  duration: number; //!< s, tAccel + tConst + tBrake
  triangular: boolean;
}

/** One move section between two positions. */
export interface MoveSection {
  kind: 'move';
  from: CranePosition;
  to: CranePosition;
  travel: AxisProfile;
  lift: AxisProfile;
  duration: number; //!< s, max(travel.duration, lift.duration)
}

/** One fork action (pick or put). */
export interface ForkStep {
  kind: 'pick' | 'put';
  at: CranePosition;
  duration: number; //!< s
}

export type CycleStep = MoveSection | ForkStep;

export interface CyclePlan {
  steps: CycleStep[];
  duration: number; //!< s, sum of all steps
}

/** Bin address in the grid (side does not change time, only fork direction). */
export interface BinAddress {
  column: number; //!< 0..columns-1
  level: number; //!< 0..levels-1
}

/** Profile of a single axis moving `distance` mm with the given limits. */
export function axisProfile(signedDistance: number, limits: AxisLimits): AxisProfile {
  const distance = Math.abs(signedDistance);
  const direction = (signedDistance === 0 ? 0 : signedDistance > 0 ? 1 : -1) as -1 | 0 | 1;
  if (distance === 0) {
    return { distance: 0, direction, tAccel: 0, tConst: 0, tBrake: 0, peakSpeed: 0, duration: 0, triangular: false };
  }
  const { speed: v, acceleration: a } = limits;
  if (!(v > 0) || !(a > 0)) throw new RangeError('axisProfile: speed and acceleration must be > 0');
  // Distance needed to reach v and brake to 0 again: v²/a.
  const fullRampDistance = (v * v) / a;
  if (distance <= fullRampDistance) {
    const t = Math.sqrt(distance / a);
    return { distance, direction, tAccel: t, tConst: 0, tBrake: t, peakSpeed: a * t, duration: 2 * t, triangular: true };
  }
  const tRamp = v / a;
  const tConst = (distance - fullRampDistance) / v;
  return { distance, direction, tAccel: tRamp, tConst, tBrake: tRamp, peakSpeed: v, duration: 2 * tRamp + tConst, triangular: false };
}

/** Move section between two arbitrary positions; both axes start together. */
export function moveSection(from: CranePosition, to: CranePosition, geo: Pick<StackerCraneGeometry, 'travel' | 'lift'>): MoveSection {
  const travel = axisProfile(to.x - from.x, geo.travel);
  const lift = axisProfile(to.z - from.z, geo.lift);
  return { kind: 'move', from, to, travel, lift, duration: Math.max(travel.duration, lift.duration) };
}

/** Position of a bin, in mm relative to the same origin as `handover`. */
export function binPosition(bin: BinAddress, geo: StackerCraneGeometry): CranePosition {
  if (bin.column < 0 || bin.column >= geo.columns || bin.level < 0 || bin.level >= geo.levels) {
    throw new RangeError(`binPosition: bin (${bin.column},${bin.level}) outside ${geo.columns}x${geo.levels}`);
  }
  return {
    x: geo.firstColumnOffset + bin.column * geo.columnPitch,
    z: geo.firstLevelOffset + bin.level * geo.levelPitch,
  };
}

function fork(kind: 'pick' | 'put', at: CranePosition, geo: StackerCraneGeometry): ForkStep {
  return { kind, at, duration: geo.forkTime };
}

function plan(steps: CycleStep[]): CyclePlan {
  let duration = 0;
  for (const s of steps) duration += s.duration;
  return { steps, duration };
}

/** The same cycle model for arbitrary place-node poses (physical mm). */
export function cycleAtPositions(store: CranePosition | null, retrieve: CranePosition | null,
  geo: Pick<StackerCraneGeometry, 'handover' | 'travel' | 'lift' | 'forkTime'>): CyclePlan {
  const steps: CycleStep[] = [];
  const forkAt = (kind: 'pick' | 'put', at: CranePosition): ForkStep => ({ kind, at, duration: geo.forkTime });
  let from = geo.handover;
  if (store) {
    steps.push(forkAt('pick', from), moveSection(from, store, geo), forkAt('put', store));
    from = store;
  }
  if (retrieve) {
    steps.push(moveSection(from, retrieve, geo), forkAt('pick', retrieve),
      moveSection(retrieve, geo.handover, geo), forkAt('put', geo.handover));
  } else if (store) steps.push(moveSection(from, geo.handover, geo));
  return plan(steps);
}

/** Single cycle storing into `bin`. */
export function singleCycleStore(bin: BinAddress, geo: StackerCraneGeometry): CyclePlan {
  const p = binPosition(bin, geo);
  return plan([
    fork('pick', geo.handover, geo),
    moveSection(geo.handover, p, geo),
    fork('put', p, geo),
    moveSection(p, geo.handover, geo),
  ]);
}

/** Single cycle retrieving from `bin`. */
export function singleCycleRetrieve(bin: BinAddress, geo: StackerCraneGeometry): CyclePlan {
  const p = binPosition(bin, geo);
  return plan([
    moveSection(geo.handover, p, geo),
    fork('pick', p, geo),
    moveSection(p, geo.handover, geo),
    fork('put', geo.handover, geo),
  ]);
}

/** Double cycle: store into `storeBin`, then retrieve from `retrieveBin` without returning in between. */
export function doubleCycle(storeBin: BinAddress, retrieveBin: BinAddress, geo: StackerCraneGeometry): CyclePlan {
  const a = binPosition(storeBin, geo);
  const b = binPosition(retrieveBin, geo);
  return plan([
    fork('pick', geo.handover, geo),
    moveSection(geo.handover, a, geo),
    fork('put', a, geo),
    moveSection(a, b, geo),
    fork('pick', b, geo),
    moveSection(b, geo.handover, geo),
    fork('put', geo.handover, geo),
  ]);
}

/** Mean single (store) and double cycle over all bins, every bin equally likely. */
export function meanCycleTimes(geo: StackerCraneGeometry): { single: number; double: number; doubleDistinct: number } {
  const bins: BinAddress[] = [];
  for (let c = 0; c < geo.columns; c++) for (let l = 0; l < geo.levels; l++) bins.push({ column: c, level: l });
  let single = 0;
  for (const b of bins) single += singleCycleStore(b, geo).duration;
  let dbl = 0;
  let dblDistinct = 0;
  for (const a of bins) {
    for (const b of bins) {
      const d = doubleCycle(a, b, geo).duration;
      dbl += d;
      if (a !== b) dblDistinct += d;
    }
  }
  const n = bins.length;
  return { single: single / n, double: dbl / (n * n), doubleDistinct: n > 1 ? dblDistinct / (n * (n - 1)) : dbl };
}
