// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * conveyor-lane.ts — the DES accumulation lane of a Conveyor (more than one part
 * on one belt).
 *
 * A belt whose capacity is 1 never uses this file: the Conveyor keeps its
 * single-zone model (one part, one Arrival at the exit) unchanged. A belt long
 * enough for several parts keeps a LANE: the parts on the belt in FIFO order,
 * head first, each with the leg it is travelling.
 *
 * The model, in one paragraph: every part moves at belt speed towards its SLOT —
 * the place where it stands when everything ahead of it stands (head at the exit,
 * each follower one part length plus the gap behind its predecessor). Reaching the
 * slot is its Arrival event. The head then runs the Conveyor's release handshake;
 * a follower parks. When the head leaves, every parked follower is sent one slot
 * forward; a follower still moving re-plans at the end of its leg. So every part
 * on the belt is either moving (exactly one pending Arrival) or parked, nothing is
 * ever cancelled, and only the head is handed downstream (FIFO).
 *
 * Positions are metres along the leading-edge path of the transit timer (0 = the
 * part's leading edge at the belt entry, L = at the exit); a negative start means
 * the part is still following its predecessor onto the belt.
 */

import type { MaterialFlowSelf, MU, TweenSpec } from '../../core/material-flow/material-flow-self';
import type { TransitTimer } from './transit-timing';
import { muBugOffset } from './mu-reference';
import { installConveyorLane } from './conveyor-lane-seam';

/** One part on the belt and the leg it travels (metres along the leading-edge path). */
export interface LaneEntry {
  mu: MU;
  /** Leading-edge position at `t0`. */
  from: number;
  /** Sim time (s) the leg started. */
  t0: number;
  /** Leading-edge position the leg ends at — where the part stands once parked. */
  to: number;
}

/** The Conveyor local fields the lane works on. */
export interface LaneLocal {
  timer: TransitTimer | null;
  /** Parts on the belt, head first. Empty while the belt holds at most its first part in single-zone mode. */
  lane: LaneEntry[];
  /** DES capacity derived from belt length, PartLength and PartGap (≥ 1). */
  slots: number;
  blockedMUs: MU[];
  transitMUs: Map<number, number>;
}
type LaneSelf = MaterialFlowSelf<LaneLocal>;

/** A leg shorter than this counts as "already there" (m). */
const EPS_M = 1e-6;
const MM_TO_M = 0.001;

function numberProp(self: LaneSelf, key: string): number {
  const v = self.prop[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * DES capacity of the belt: floor(belt length / (PartLength + PartGap)), at least 1.
 * A PartLength of 0 (or less) keeps the single-zone model. The belt length is the
 * travel distance the transit time uses (snap to snap, else the belt bounds), in mm.
 */
export function conveyorSlots(self: LaneSelf): number {
  const timer = self.local.timer;
  const partLength = numberProp(self, 'PartLength');
  if (!timer || partLength <= 0) return 1;
  const pitch = partLength + Math.max(0, numberProp(self, 'PartGap'));
  const lengthMm = timer.transitTime * timer.speed;
  // The small tolerance keeps a belt that is an exact multiple of the pitch
  // (2500 mm, pitch 1250 mm) from losing a slot to floating-point noise.
  const n = Math.floor(lengthMm / pitch + 1e-6);
  return Number.isFinite(n) && n > 1 ? n : 1;
}

/** Slot pitch of one part (m): its own length along the flow — PartLength when the part has no size — plus the gap. */
function pitchOf(self: LaneSelf, mu: MU): number {
  const own = 2 * muBugOffset(mu);
  const length = own > 0 ? own : Math.max(0, numberProp(self, 'PartLength')) * MM_TO_M;
  return length + Math.max(0, numberProp(self, 'PartGap')) * MM_TO_M;
}

/** Leading-edge position of a lane entry at `now`. */
function positionAt(self: LaneSelf, e: LaneEntry, now: number): number {
  return Math.min(e.from + beltSpeed(self) * (now - e.t0), e.to);
}

function beltSpeed(self: LaneSelf): number {
  return self.local.timer!.speed * MM_TO_M; // mm/s → m/s
}

/** The full entry → exit path of `mu` (origin positions) and its length in metres. */
function pathOf(self: LaneSelf, mu: MU): { from: readonly number[]; to: readonly number[]; length: number; spec: TweenSpec } {
  const spec = self.local.timer!.tween(mu);
  const t = spec.tween as { from: readonly number[]; to: readonly number[] };
  return { from: t.from, to: t.to, length: Math.hypot(t.to[0] - t.from[0], t.to[1] - t.from[1], t.to[2] - t.from[2]), spec };
}

function pointAt(path: { from: readonly number[]; to: readonly number[]; length: number }, s: number): [number, number, number] {
  const k = path.length > EPS_M ? s / path.length : 0;
  return [
    path.from[0] + (path.to[0] - path.from[0]) * k,
    path.from[1] + (path.to[1] - path.from[1]) * k,
    path.from[2] + (path.to[2] - path.from[2]) * k,
  ];
}

/** Slot of the entry at `index`: the exit minus the pitch of everything ahead. */
function slotOf(self: LaneSelf, index: number, length: number): number {
  let s = length;
  for (let i = 0; i < index; i++) s -= pitchOf(self, self.local.lane[i].mu);
  return s;
}

/** Schedule the Arrival that ends the entry's leg, with the matching position tween. */
function scheduleLeg(
  self: LaneSelf, e: LaneEntry,
  path: { from: readonly number[]; to: readonly number[]; length: number },
  startPoint?: readonly [number, number, number],
): void {
  const spec: TweenSpec = {
    tween: {
      kind: 'position',
      target: (e.mu as { visual?: unknown }).visual ?? null,
      muId: e.mu.id,
      from: startPoint ?? pointAt(path, e.from),
      to: pointAt(path, e.to),
    },
  };
  const duration = Math.max(0, e.to - e.from) / beltSpeed(self);
  self.local.transitMUs.set(e.mu.id, self.in(duration, 'Arrival', e.mu, spec));
}

/** True while the belt runs the lane model (set up for more than one part and holding one). */
export function laneActive(l: LaneLocal): boolean {
  return l.lane.length > 0;
}

/**
 * Room for one more part? The count is the runner's MaxCapacity check; this adds
 * the physical one for parts longer than PartLength: the stacked parts plus the
 * new one must fit on the belt. An empty belt always takes a part.
 */
export function laneHasRoom(self: LaneSelf, mu: MU): boolean {
  const l = self.local;
  if (l.lane.length === 0 || !l.timer) return true;
  const path = pathOf(self, l.lane[0].mu);
  const tail = slotOf(self, l.lane.length, path.length);       // where the new part's leading edge would stand
  return tail - (pitchOf(self, mu) - Math.max(0, numberProp(self, 'PartGap')) * MM_TO_M) >= -EPS_M;
}

/**
 * Take `mu` into the lane and start its first leg. `pose` (plan-631 take-over) is
 * the leading-edge position the part was set down at plus its world position;
 * without it the part enters at the belt entry — or, when its predecessor has not
 * cleared the entry yet, one pitch behind that predecessor.
 * Returns false when the belt runs single-zone (the caller keeps the legacy path).
 */
export function laneAccept(
  self: LaneSelf, mu: MU,
  pose?: { s: number; position: readonly [number, number, number] },
): boolean {
  const l = self.local;
  if (l.slots <= 1 || !l.timer) return false;
  const now = self.now;
  const path = pathOf(self, mu);
  if (!(path.length > EPS_M)) return false;                    // degenerate belt → single zone
  const last = l.lane[l.lane.length - 1];
  let index = l.lane.length;
  let from = 0;
  if (pose) {
    from = pose.s;
    // A part set down ahead of parts already on the belt takes its place in the order.
    while (index > 0 && positionAt(self, l.lane[index - 1], now) < from) index--;
  } else if (last) {
    from = Math.min(0, positionAt(self, last, now) - pitchOf(self, last.mu));
  }
  const entry: LaneEntry = { mu, from, t0: now, to: from };
  l.lane.splice(index, 0, entry);
  entry.to = Math.max(slotOf(self, index, path.length), from);
  scheduleLeg(self, entry, path, pose?.position);
  return true;
}

/**
 * The Arrival of a lane part. `'exit'`: the head stands at the exit (or the part
 * is not a lane part) — run the release handshake. `'moving'`: the way ahead
 * opened meanwhile, the next leg is scheduled. `'parked'`: a follower stands in
 * its slot behind its predecessor.
 */
export function laneArrival(self: LaneSelf, mu: MU): 'exit' | 'moving' | 'parked' {
  const l = self.local;
  const index = l.lane.findIndex(e => e.mu === mu);
  if (index < 0) return 'exit';
  const entry = l.lane[index];
  const path = pathOf(self, mu);
  const slot = slotOf(self, index, path.length);
  if (slot - entry.to > EPS_M) {
    entry.from = entry.to; entry.t0 = self.now; entry.to = slot;
    scheduleLeg(self, entry, path);
    return 'moving';
  }
  if (index === 0) return 'exit';
  parkInOrder(l, mu);
  return 'parked';
}

/** Park `mu` in `blockedMUs` at its place in the lane order (a non-lane part goes to the end). */
export function parkInOrder(l: LaneLocal, mu: MU): void {
  const order = (m: MU): number => l.lane.findIndex(e => e.mu === m);
  const mine = order(mu);
  if (mine >= 0) {
    for (let i = 0; i < l.blockedMUs.length; i++) {
      const other = order(l.blockedMUs[i]);
      if (other > mine) { l.blockedMUs.splice(i, 0, mu); return; }
    }
  }
  l.blockedMUs.push(mu);
}

/**
 * The lane's first part, when it is parked AT THE EXIT. A first part parked
 * further back (its predecessor has just left, it has not moved up yet) is not
 * ready to be handed on.
 */
export function parkedHead(self: LaneSelf): MU | null {
  const l = self.local;
  const head = l.lane[0];
  if (!head || l.blockedMUs[0] !== head.mu || !l.timer) return null;
  return pathOf(self, head.mu).length - head.to <= EPS_M ? head.mu : null;
}

/** Take `mu` out of the lane (it leaves the belt). True when it was a lane part. */
export function laneRemove(l: LaneLocal, mu: MU): boolean {
  const index = l.lane.findIndex(e => e.mu === mu);
  if (index < 0) return false;
  l.lane.splice(index, 1);
  return true;
}

/** After a part left: send every parked follower forward to its new slot. */
export function laneAdvance(self: LaneSelf): void {
  const l = self.local;
  if (l.lane.length === 0 || !l.timer) return;
  const now = self.now;
  for (let index = 0; index < l.lane.length; index++) {
    const entry = l.lane[index];
    const parkedAt = l.blockedMUs.indexOf(entry.mu);
    if (parkedAt < 0) continue;                                // moving → re-plans at its own Arrival
    const path = pathOf(self, entry.mu);
    const slot = slotOf(self, index, path.length);
    if (slot - entry.to <= EPS_M) continue;                    // already in its slot (the parked head)
    l.blockedMUs.splice(parkedAt, 1);
    entry.from = entry.to; entry.t0 = now; entry.to = slot;
    scheduleLeg(self, entry, path);
  }
}

installConveyorLane({
  conveyorSlots, laneAccept, laneActive, laneAdvance, laneArrival, laneHasRoom, laneRemove, parkInOrder, parkedHead,
});
