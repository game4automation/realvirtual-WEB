// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * source-des-modes.ts — the DES modes of the `Source` behaviour: the interval arrival clock and
 * the signal requests. Moved out of `behaviors/Source.ts` unchanged, because only a DES run
 * executes them: the DES runner imports this module (through its `source-des-arrival` import
 * line), so the code loads with the runner and never at start-up.
 *
 * It must not import `Source.ts` (loading that file registers the behaviour, see
 * source-des-arrival.ts). What it needs from there — the hand-over, the counted spawn, the
 * heartbeat interval and the two mode predicates — arrives through `sourceDesHost()`, which
 * `Source.ts` fills at ITS module load; the type import below is erased.
 */

import type { RV } from './behavior-kit';
import type { SourceLocal } from '../Source';
import { isDesRestoring } from '../../core/material-flow/des-restore-guard';
import {
  ARRIVAL_DUE, ARRIVAL_RETRY, OPEN_REQUESTS, installSourceDesModes, setSourceExitObserver,
  setSourceGenerationRequester, sourceArrivalSampler, sourceDesHost,
} from './source-des-arrival';

// The DES runner's one import line of the Source seam points here, so this module loads with it.
export { bindSourceDesArrival, scriptSources } from './source-des-arrival';

const intervalMode = (self: RV.Self<SourceLocal>): boolean => sourceDesHost().intervalMode(self);
const signalMode = (self: RV.Self<SourceLocal>): boolean => sourceDesHost().signalMode(self);
const emitIfDownstreamFree = (self: RV.Self<SourceLocal>, mint: boolean): void => sourceDesHost().emitIfDownstreamFree(self, mint);
const spawnCounted = (self: RV.Self<SourceLocal>): RV.MU => sourceDesHost().spawnCounted(self);
const generationInterval = (self: RV.Self<SourceLocal>): number => sourceDesHost().generationInterval(self);

// ── DES arrival clock (plan-2435 on the interval mode of DES gap #10) ───────────────────
//
// State machine, all of it snapshot data (self.prop / self.local / the queue):
//   waiting  — no unit held; ONE queued Generate event at `prop[ARRIVAL_DUE]`.
//   pending  — the due unit was minted but the successor could not take it;
//              `local.pending` holds it, no arrival is scheduled, and at most one
//              release-only retry (`prop[ARRIVAL_RETRY]`) is queued.
// An arrival is minted ONLY by the Generate event of its deadline. A "downstream
// free" wake and a retry only hand over the held unit; the clock for the next
// arrival starts at that hand-over (`scheduleArrival`), never earlier.

/** Lower bound of the mean inter-arrival time (s) — also enforced at the input. */
const MIN_INTER_ARRIVAL = 0.1;

// The DES runner binds a stateless sampler per source through the side-effect-free shared module
// (it must not import Source.ts: loading it registers the behaviour, see source-des-arrival.ts).
setSourceExitObserver((self, mu) => {
  // A Processing attachment can complete the outgoing transfer after the Source hook returned;
  // the observer starts the next arrival clock at that actual hand-over. Hand-overs inside a
  // Source hook are settled by the hook.
  const source = self as RV.Self<SourceLocal>;
  if (!(intervalMode(source) || signalMode(source)) || source.local.emitting || source.local.pending !== mu) return;
  source.local.pending = null;
  if (signalMode(source)) serveRequests(source);
  else scheduleArrival(source);
});

// The DES runner's `self.source(path).spawn()` of a Model-Script enters here: the same request a rising edge makes.
setSourceGenerationRequester(self => {
  const mu = requestGeneration(self as RV.Self<SourceLocal>);
  return mu ? { id: mu.id, generation: (mu as { generation?: number }).generation } : null;
});

function mayMint(self: RV.Self<SourceLocal>): boolean {
  return !(self.prop.LimitNumber === true && self.local.generated >= Number(self.prop.MaxNumberMUs));
}

/** Starts the clock for the next arrival: one drawn inter-arrival time from now. */
function scheduleArrival(self: RV.Self<SourceLocal>): void {
  if (self.local.pending || typeof self.prop[ARRIVAL_DUE] === 'number' || !mayMint(self)) return;
  const stored = Number(self.prop.Interval);
  if (!Number.isFinite(stored)) throw new Error('Source: Interval must be finite');
  const mean = Math.max(MIN_INTER_ARRIVAL, stored);
  let delay = mean;
  if (self.prop.ArrivalDistribution === 'Exponential') {
    const rng = self.rngFor('source:arrival');
    const sampler = sourceArrivalSampler(self);
    if (rng && !sampler) throw new Error('Source: DES arrival sampler is not bound');
    if (rng) delay = sampler!(rng, mean);
  }
  const due = self.now + delay;
  self.prop[ARRIVAL_DUE] = due;
  self.at(due, 'Generate', null);
}

/** Hands the held unit over if the successor takes it; never mints. */
function releaseArrival(self: RV.Self<SourceLocal>): void {
  if (!self.local.pending || self.local.emitting) return;
  emitIfDownstreamFree(self, false);
  if (!self.local.pending) scheduleArrival(self);
}

/** Arms the one release-only retry while a unit is held (missed-wake safety net,
 *  the same cadence as the OnDemand heartbeat). It never mints. */
function armRetry(self: RV.Self<SourceLocal>): void {
  if (!self.local.pending || typeof self.prop[ARRIVAL_RETRY] === 'number') return;
  const at = self.now + generationInterval(self);
  self.prop[ARRIVAL_RETRY] = at;
  self.at(at, 'Generate', null);
}

/** `onGenerate` in Interval mode: the start kick, an arrival deadline or a retry. */
function onArrivalEvent(self: RV.Self<SourceLocal>): void {
  if (self.prop[ARRIVAL_RETRY] === self.now) delete self.prop[ARRIVAL_RETRY];
  if (self.local.pending) {
    releaseArrival(self);
    armRetry(self);
    return;
  }
  const due = self.prop[ARRIVAL_DUE];
  if (typeof due !== 'number') {   // start kick: the first unit is minted at start, as in every source mode
    if (!mayMint(self)) return;
    self.local.pending = spawnCounted(self);
    releaseArrival(self);
    armRetry(self);
    return;
  }
  if (self.now < due) return;                                      // retry after a hand-over
  delete self.prop[ARRIVAL_DUE];
  if (!mayMint(self)) return;
  // The arrival exists at its deadline, also when the successor is busy.
  self.local.pending = spawnCounted(self);
  releaseArrival(self);
  armRetry(self);
}

// ── Signal mode: one MU per rising edge of SourceGenerate (see the mode description in Source.ts) ──

function openRequests(self: RV.Self<SourceLocal>): number {
  return Number(self.prop[OPEN_REQUESTS] ?? 0);
}

/**
 * THE request: one more MU is wanted now (rising edge or script call). Returns the MU this call
 * minted, null when it had to wait behind a held unit / open requests or the limit is reached.
 */
function requestGeneration(self: RV.Self<SourceLocal>): RV.MU | null {
  if (!signalMode(self) || !mayMint(self)) return null;
  const before = openRequests(self);
  self.prop[OPEN_REQUESTS] = before + 1;
  const minted = serveRequests(self);
  return before === 0 ? minted : null;
}

/** Hands over the held unit, then mints and hands over one unit per open request while the successor takes them. */
function serveRequests(self: RV.Self<SourceLocal>): RV.MU | null {
  const l = self.local;
  if (l.serving || l.emitting) return null;
  l.serving = true;
  let first: RV.MU | null = null;
  try {
    for (;;) {
      if (l.pending) {
        emitIfDownstreamFree(self, false);
        if (l.pending) break;                       // the successor is still full: keep the requests
      }
      if (openRequests(self) === 0) break;
      if (!mayMint(self)) { delete self.prop[OPEN_REQUESTS]; break; }
      const open = openRequests(self) - 1;
      if (open > 0) self.prop[OPEN_REQUESTS] = open; else delete self.prop[OPEN_REQUESTS];
      const mu = spawnCounted(self);
      first ??= mu;
      l.pending = mu;
      emitIfDownstreamFree(self, false);
      if (l.pending) break;
    }
  } finally {
    l.serving = false;
  }
  if (l.pending) armRetry(self);
  return first;
}

/** A value arrived on the `SourceGenerate` signal: a false->true edge is one request. */
function onGenerateSignal(self: RV.Self<SourceLocal>, value: unknown): void {
  const on = value === true;
  const edge = on && !self.local.signalWasOn;
  self.local.signalWasOn = on;
  // A level written by a snapshot restore is restored state, not an edge.
  if (!edge || isDesRestoring()) return;
  requestGeneration(self);
}

installSourceDesModes({ onArrivalEvent, releaseArrival, serveRequests, onGenerateSignal });
