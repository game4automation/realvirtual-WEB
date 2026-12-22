// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-stopper-push.ts — the push step of `TransportStopper.Push` (plan-2325
 * Phase 1). LAZY: the transport manager loads it through
 * `rv-stopper-push-loader.ts` once a pushing stopper exists, so a model
 * without one never pays for it.
 *
 * A pushing stopper is a KINEMATIC pusher (a chain dog): it is never held back
 * by what it touches. Per transport tick and per pushing stopper:
 *
 *  1. Motion: the horizontal displacement of the box centre since the previous
 *     tick (`prevBounds` → `bounds`, y = 0). No history (`hasPrev` false after a
 *     reset, a teleport, a layout op) → no push.
 *  2. Contact: the free MUs in the XZ window of the swept box, each tested with
 *     {@link sweptPushDepth} (swept — no tunnelling; vertical overlap with the
 *     box at its end pose, so a dog diving below the part's underside lets go).
 *  3. Contact chain: the parts hit by ONE pusher are processed in the order of
 *     their start position along the push direction; each one also clears the
 *     swept path of the parts of its group moved before it. Two parts in one
 *     long sweep end up one behind the other, never stacked on the front face.
 *  4. Push: the part moves along the push direction — clone MUs through their
 *     parent frame, instanced MUs in world space — and is re-indexed (`reindexMU`).
 *  5. Cascade: every pushed part becomes a swept pusher itself (its box before →
 *     after the move), one breadth-first pass over a preallocated queue, with the
 *     same contact chain per group. No allocation in the steady state.
 *  6. Obstacle (F4): a part pushed into a fixed obstacle (a stopper without
 *     Push, an active Block zone) still moves — the pusher cannot be held — and
 *     the stopper reports `transport-stopper-push-blocked` once.
 *
 * Never pushed (F3, F10): gripped / held, physics-owned, passive (`loadedOn`)
 * and marked MUs, and the stopper's own carrier MU (with what it carries).
 */

import { Box3, Vector3 } from 'three';
import type { InstancedMovingUnit, RVMovingUnit } from './rv-mu';
import { isOwnCarrier, type RVTransportStopper } from './rv-transport-stopper';
import { isPhysicsOwned } from './rv-mu-owner';
import type { AABB } from './rv-aabb';
import { sweepInterval, sweepIntervalOut, type MinMax } from './rv-swept-aabb';

type MU = RVMovingUnit | InstancedMovingUnit;

const AXES_XZ = ['x', 'z'] as const;

/** Gap a pushed part keeps to its pusher's front face (m) — the same 0.1 mm as the stopper clamp. */
export const PUSH_CONTACT_EPS = 1e-4;

/** What the push step needs from the transport manager. */
export interface StopperPushHost {
  /** Live MU count (bounds the cascade). */
  readonly mus: readonly MU[];
  queryMUsXZ(min: ArrayLike<number>, max: ArrayLike<number>, out: MU[]): number;
  /** AABB + grid cell after an external pose change. */
  reindexMU(mu: MU): void;
  /** Allowed travel against the FIXED obstacles (stoppers without Push, active Block zones). */
  clampObstacleTravel(mu: MU, direction: Vector3, distance: number): number;
  /** F12: open this tick's `PreciseTiming` sweep before the part moves (no-op when off). */
  beginPushSweep(mu: MU): void;
}

// ─── kernels (same slab interval as `sweptClamp`) ──────────────────

/** Twice the signed distance of the centre of `mu` ahead of the centre of `box` along `dir` (XZ). */
function aheadOf(mu: MinMax, box: MinMax, dir: Vector3): number {
  return ((mu.min.x + mu.max.x) - (box.min.x + box.max.x)) * dir.x
    + ((mu.min.z + mu.max.z) - (box.min.z + box.max.z)) * dir.z;
}

/** Smallest travel of `mu` along `dir` (XZ) that clears it from `box` on one moving axis. */
function exitTravel(box: MinMax, mu: MinMax, dir: Vector3): number {
  let depth = Infinity;
  for (const axis of AXES_XZ) {
    const d = dir[axis];
    if (Math.abs(d) < 1e-9) continue;
    const exit = d > 0 ? (box.max[axis] - mu.min[axis]) / d : (box.min[axis] - mu.max[axis]) / d;
    if (exit < depth) depth = exit;
  }
  return depth > 0 && depth !== Infinity ? depth : -1;
}

/**
 * Push depth of a box that moved from `prev` to `end` — horizontally
 * `distance` metres along the unit vector `direction` (y = 0) — against the
 * static part box `mu`: how far the part has to move along `direction` so it
 * sits in front of the box again. `-1` = no contact this tick.
 *
 *  - Swept over the horizontal travel, so a step longer than the part never
 *    tunnels through it.
 *  - A part already overlapping the box at `prev` counts as penetration, as long
 *    as its centre lies ahead of the box centre (a part behind the box is left
 *    alone — the box moves away from it).
 *  - Vertical overlap is tested against `end` (F5): a box that dropped below the
 *    part's underside this tick no longer pushes it.
 */
export function sweptPushDepth(prev: Box3, end: Box3, mu: AABB, direction: Vector3, distance: number): number {
  if (prev.isEmpty() || end.isEmpty() || !(distance > 0)) return -1;
  if (mu.max.y <= end.min.y || mu.min.y >= end.max.y) return -1;
  if (!sweepInterval(mu, prev, direction, AXES_XZ)) return -1;
  const enter = sweepIntervalOut[0], leave = sweepIntervalOut[1];
  if (leave < enter || enter > distance || leave <= 0) return -1;
  if (aheadOf(mu, prev, direction) <= 0) return -1;
  return exitTravel(end, mu, direction);
}

/** F3 + F10: may `stopper` push `mu`? */
function pushable(stopper: RVTransportStopper, mu: MU): boolean {
  if (mu.markedForRemoval || isPhysicsOwned(mu)) return false;
  if (!mu.isInstanced) {
    const clone = mu as RVMovingUnit;
    if (clone.heldBy !== null || clone.loadedOn !== null) return false;
  }
  return !isOwnCarrier(stopper, mu);
}

/** The push pass; one instance per transport manager, scratch reused across ticks. */
export class StopperPush {
  private readonly _cand: MU[] = [];
  /** Contact group of one pusher, sorted by start projection (then id), with its depths. */
  private readonly _group: MU[] = [];
  private readonly _groupProj: number[] = [];
  private readonly _groupDepth: number[] = [];
  /** Queue of moved parts; per entry its box before / after the move and the travel. */
  private readonly _queue: MU[] = [];
  private readonly _qPrev: Box3[] = [];
  private readonly _qEnd: Box3[] = [];
  private readonly _qDist: number[] = [];
  /** Projection of the part's centre on the push direction BEFORE its first move this push (×2). */
  private readonly _qOrig: number[] = [];
  private readonly _min = new Float64Array(3);
  private readonly _max = new Float64Array(3);
  private readonly _dir = new Vector3();
  private readonly _tmp = new Vector3();
  private _qLen = 0;

  /**
   * Run the push of every stopper in `stoppers` (the manager's pushing stoppers
   * of this tick). `carried = false`: stoppers that do NOT ride an MU (pass A,
   * before MU transport); `carried = true`: stoppers riding an MU (pass B, after
   * the carriers moved — their box is recomputed first, the history kept; the
   * manager refreshed every MU box and grid cell before this pass).
   */
  run(host: StopperPushHost, stoppers: readonly RVTransportStopper[], carried: boolean): void {
    for (let i = 0; i < stoppers.length; i++) {
      const stopper = stoppers[i];
      if ((stopper.carrier !== null) !== carried) continue;
      if (!stopper.Push || !stopper.Enabled || !stopper.isOwner || stopper.isRuntimeTemplate) continue;
      if (carried) stopper.updateBounds(false);
      this._pushOne(host, stopper);
    }
  }

  private _pushOne(host: StopperPushHost, stopper: RVTransportStopper): void {
    if (!stopper.hasPrev) return;
    const prev = stopper.prevBounds;
    const end = stopper.bounds;
    if (prev.isEmpty() || end.isEmpty()) return;
    const dx = ((end.min.x + end.max.x) - (prev.min.x + prev.max.x)) * 0.5;
    const dz = ((end.min.z + end.max.z) - (prev.min.z + prev.max.z)) * 0.5;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (!(dist > 1e-9)) return;
    const dir = this._dir.set(dx / dist, 0, dz / dist);

    this._qLen = 0;
    // Direct contacts in the XZ window of the swept stopper box.
    this._collect(host, stopper, prev, end, dist, null, -Infinity);
    this._moveGroup(host, stopper);

    // Cascade: every moved part pushes what its own swept box meets.
    const limit = 4 * host.mus.length + 16;
    for (let qi = 0; qi < this._qLen && qi < limit; qi++) {
      this._collect(host, stopper, this._qPrev[qi], this._qEnd[qi], this._qDist[qi], this._queue[qi], this._qOrig[qi]);
      this._moveGroup(host, stopper);
    }
    const queue = this._queue;
    for (let i = 0; i < this._qLen; i++) queue[i] = undefined as unknown as MU;
    this._qLen = 0;
  }

  /**
   * Fill the contact group of a box swept from `prev` to `end` (`dist` along the
   * current direction): pushable parts with a push depth ≥ 0, insertion-sorted by
   * the projection of their centre on the push direction BEFORE this push moved
   * anything, the engine MU id as the stable tie-breaker — independent of the
   * order the broad phase returns. A part that started behind the pusher `self`
   * (`selfOrig`) is never pushed by it, even when its own move put it into the
   * pusher's swept path (no ping-pong inside one push).
   */
  private _collect(
    host: StopperPushHost, stopper: RVTransportStopper, prev: Box3, end: Box3, dist: number,
    self: MU | null, selfOrig: number,
  ): void {
    const dir = this._dir;
    const min = this._min, max = this._max;
    min[0] = Math.min(prev.min.x, end.min.x); min[1] = Math.min(prev.min.y, end.min.y); min[2] = Math.min(prev.min.z, end.min.z);
    max[0] = Math.max(prev.max.x, end.max.x); max[1] = Math.max(prev.max.y, end.max.y); max[2] = Math.max(prev.max.z, end.max.z);
    const cand = this._cand;
    const n = host.queryMUsXZ(min, max, cand);
    const group = this._group, groupProj = this._groupProj, groupDepth = this._groupDepth;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const mu = cand[i];
      cand[i] = undefined as unknown as MU;
      if (mu === self || !pushable(stopper, mu)) continue;
      const a = mu.aabb;
      if (a.max.x <= min[0] || a.min.x >= max[0] || a.max.z <= min[2] || a.min.z >= max[2]) continue;
      const proj = this._origProj(mu);
      if (self !== null && (proj < selfOrig || (proj === selfOrig && mu.id < self.id))) continue;
      const depth = sweptPushDepth(prev, end, a, dir, dist);
      if (depth < 0) continue;
      let j = k++;
      while (j > 0 && (groupProj[j - 1] > proj || (groupProj[j - 1] === proj && group[j - 1].id > mu.id))) {
        group[j] = group[j - 1];
        groupProj[j] = groupProj[j - 1];
        groupDepth[j] = groupDepth[j - 1];
        j--;
      }
      group[j] = mu;
      groupProj[j] = proj;
      groupDepth[j] = depth;
    }
    group.length = k;
  }

  /**
   * Move the current group in order: each part travels at least its own depth
   * and far enough to clear the swept path of every part of the group moved
   * before it (the contact chain), then joins the cascade queue.
   */
  private _moveGroup(host: StopperPushHost, stopper: RVTransportStopper): void {
    const group = this._group;
    const k = group.length;
    if (k === 0) return;
    const dir = this._dir;
    const first = this._qLen;
    for (let i = 0; i < k; i++) {
      const mu = group[i];
      group[i] = undefined as unknown as MU;
      let travel = this._groupDepth[i];
      for (let j = first; j < this._qLen; j++) {
        const t = sweptPushDepth(this._qPrev[j], this._qEnd[j], mu.aabb, dir, this._qDist[j]);
        if (t > travel) travel = t;
      }
      this._move(host, stopper, mu, travel + PUSH_CONTACT_EPS, this._groupProj[i]);
    }
    group.length = 0;
  }

  /** Start projection (×2) of `mu` in this push: its first queue entry, else its current box. */
  private _origProj(mu: MU): number {
    for (let q = 0; q < this._qLen; q++) {
      if (this._queue[q] === mu) return this._qOrig[q];
    }
    const a = mu.aabb, dir = this._dir;
    return (a.min.x + a.max.x) * dir.x + (a.min.z + a.max.z) * dir.z;
  }

  /** Move `mu` by `s` metres along the current push direction (F4 obstacle check first) and queue it. */
  private _move(host: StopperPushHost, stopper: RVTransportStopper, mu: MU, s: number, orig: number): void {
    const q = this._qLen++;
    const prevBox = this._qPrev[q] ??= new Box3();
    const endBox = this._qEnd[q] ??= new Box3();
    prevBox.min.copy(mu.aabb.min);
    prevBox.max.copy(mu.aabb.max);
    const dir = this._dir;
    host.beginPushSweep(mu);
    if (host.clampObstacleTravel(mu, dir, s) < s - 1e-6) stopper.reportPushBlocked();
    const p = mu.getWorldPosition(this._tmp).addScaledVector(dir, s);
    if (!mu.isInstanced) {
      const parent = (mu as RVMovingUnit).node.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        parent.worldToLocal(p);
      }
    }
    mu.setPosition(p);
    host.reindexMU(mu);
    endBox.min.copy(mu.aabb.min);
    endBox.max.copy(mu.aabb.max);
    this._queue[q] = mu;
    this._qDist[q] = s;
    this._qOrig[q] = orig;
  }
}
