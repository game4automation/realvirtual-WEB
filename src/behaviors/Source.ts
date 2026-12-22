// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Source — material-flow GENERATOR definition (Plan 194 §2.2, P3).
 *
 * Authored as a `defineLibraryComponent` (`kind:'source'`, `inert:true`) so the
 * unified-simulation surface (registry + DES hooks) covers MU generation. ONE
 * definition, but only TWO layers carry effect here:
 *
 *   - `des.onGenerate(self)` — the EVENT-DRIVEN path (private DESRunner, P5):
 *     mint a fresh MU and transfer it to the first free output, then schedule the
 *     next generation from the spawn schedule (Interval / Distance / OnSignal).
 *   - `continuous` — a thin, INERT pass-through marker.
 *
 * ── Why the component is inert (the double-spawn guard) ─────────────────────
 *
 * The CONTINUOUS spawn driver is the engine component `RVSource`
 * (`src/core/engine/rv-source.ts`), constructed from `rv_extras['Source']` by the
 * scene loader and ticked by the transport manager. It owns template resolution,
 * ghost/preview rendering, placement gating, and the actual clone/instanced
 * spawn. This behavior MUST NOT re-implement any of that: if its `continuous`
 * block spawned, every Source asset would spawn TWICE (engine + behavior) on the
 * default path — a regression. So `inert:true` runs setup but registers NO
 * fixedUpdate. The definition exists for the material-flow registry (dual
 * discovery, §2.6) and for the `des` adapter; it does NOT drive the continuous
 * simulation.
 *
 * The behavior binds only when a placed asset's name matches `*Source*` (the
 * BehaviorManager matches `models[]` against the GLB filename / LayoutObject
 * asset name, never against inner node names), so it never collides with an
 * arbitrary `Source` rv_extras entry on some inner node.
 *
 * Schema is mode-agnostic and read straight from `rv_extras['Source']` — the
 * same fields the engine `RVSource` consumes (Interval / GenerateIfDistance /
 * AutomaticGeneration / ThisObjectAsMU). No values are duplicated; the schema is
 * registered for inspector visibility and consumed by the DES generator.
 */

import { defineLibraryComponent, type RV } from './_shared/behavior-kit';
import type { PoseFallbackReason } from '../core/material-flow/material-flow-self';
import { reportProblem } from '../core/hmi/problems-store';
import { debug } from '../core/engine/rv-debug';
import { ARRIVAL_DUE, ARRIVAL_RETRY, OPEN_REQUESTS, setSourceDesHost, sourceDesModes } from './_shared/source-des-arrival';
import { isDesRestoring } from '../core/material-flow/des-restore-guard';

// ── DES modes (interval arrival clock, signal requests) ─────────────────────────────────
//
// Their bodies live in `_shared/source-des-modes.ts` and load with the DES runner, never at
// start-up: only a DES run executes them. This file keeps the mode predicates, the hand-over
// (`emitIfDownstreamFree`) and the OnDemand heartbeat, and gives the modes the helpers they
// call back into through the side-effect-free seam (`setSourceDesHost`, end of this file).

/**
 * Interval mode (DES gap #10): `AutomaticGeneration=false` with `Interval > 0` means one
 * MU every `Interval` seconds - the meaning the engine RVSource and Unity give it - and
 * not "generation off". Back-pressure still holds: at most one generated MU waits.
 */
function intervalMode(self: RV.Self<SourceLocal>): boolean {
  return !signalMode(self) && self.prop['AutomaticGeneration'] === false && Number(self.prop['Interval'] ?? 0) > 0;
}

// ── Signal mode: one MU per rising edge of SourceGenerate (DES, same meaning as the engine RVSource) ──
//
// A bound `SourceGenerate` slot governs the source: no automatic and no interval generation. Every
// false->true edge (and every script call, see `requestGeneration`) is ONE request. Requests are counted in
// `prop[OPEN_REQUESTS]` (snapshot data). A request mints its unit when no unit is held; while the successor
// refuses, the held unit waits (`pending`) and further requests stay open - none is lost - and are served
// in order as the successor frees (`onDownstreamReady`) or on the release-only retry. A level that stays
// true is no new edge. A request beyond `LimitNumber` is dropped.

/** The signal address a `SourceGenerate` value names: a non-empty string or a typed ComponentReference path. */
function generateAddressOf(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  const ref = value as { type?: unknown; path?: unknown } | null | undefined;
  return ref?.type === 'ComponentReference' && typeof ref.path === 'string' && ref.path.length > 0 ? ref.path : null;
}

/** True while `SourceGenerate` is bound: the signal (and the API call) is the only trigger.
 * An uninitialised local (no setup) is not signal mode. */
function signalMode(self: RV.Self<SourceLocal>): boolean {
  return typeof self.local.generateAddress === 'string';
}

interface GenerateStore {
  getByPath?(path: string): unknown;
  subscribeByPath?(path: string, cb: (value: unknown) => void): () => void;
}

/** Seconds between generations, derived from the mode-agnostic schema. */
function generationInterval(self: RV.Self<SourceLocal>): number {
  const interval = Number(self.prop['Interval'] ?? 0);
  // Default cadence mirrors the engine RVSource (3 s) when no interval is set.
  return interval > 0 ? interval : 3;
}

/** Per-instance DES state. `pending` is the at-most-one MU generated but held
 *  because the downstream is full (ZPA pull, plan-225 B2) — null when idle.
 *  `emitting` is the re-entrancy lock around a hand-over attempt (pose or standard)
 *  (plan-638); `poseFallbackReported` the fallback reasons already reported. */
export interface SourceLocal {
  generated: number;
  pending: RV.MU | null;
  emitting: boolean;
  /** `SourceGenerate` signal address while that slot is bound (signal mode), else null. */
  generateAddress: string | null;
  /** Last seen `SourceGenerate` level (edge detection). */
  signalWasOn: boolean;
  /** Unsubscribe of the `SourceGenerate` subscription (once per bind). */
  signalSub: (() => void) | null;
  /** Re-entrancy lock of `serveRequests`. */
  serving: boolean;
  poseFallbackReported: PoseFallbackReason[];
}

/** Fallback reasons that are the normal case, not a finding (no Problems entry).
 *  `pose-refused` is one of them: the source lies on a belt but its origin is beside
 *  or above the rollers, so the MU simply enters at the belt start. Nothing is wrong
 *  and there is nothing to fix; it is a debug log line (category `transport`),
 *  not a Problems entry that would count in the badge. */
function isSilentFallback(reason: PoseFallbackReason): boolean {
  return reason === 'no-backend' || reason === 'not-contained' || reason === 'pose-refused';
}

/** One Problems info per source and reason: the source lies on a belt but
 *  cannot hand over at its spawn pose, so the MU starts at the belt entry. */
function reportPoseFallback(self: RV.Self<SourceLocal>, reason: PoseFallbackReason): void {
  const reported = (self.local.poseFallbackReported ??= []);
  if (reported.includes(reason)) return;
  if (isSilentFallback(reason)) {
    if (reason === 'pose-refused') {
      reported.push(reason);
      debug('transport', `Source '${self.root.name}' hands over at the belt entry: its spawn pose is beside or above the rollers of the belt it lies on`);
    }
    return;
  }
  reported.push(reason);
  reportProblem({
    id: `source-pose-unsupported:${self.root.name}:${reason}`,
    severity: 'info',
    code: 'source-pose-unsupported',
    title: `Source '${self.root.name}' hands over at the belt entry, not at its spawn pose`,
    detail: `reason ${reason}; the MU takes the standard transfer and starts at the entry of the belt it lies on`,
    nodePath: self.root.name,
  });
}

/** The standard (pre plan-638) hand-over of `mu`: transfer if the successor can
 *  take it, else hold it as `pending`. */
function standardEmit(self: RV.Self<SourceLocal>, mu: RV.MU, out: RV.Port | undefined): void {
  if (self.downstreamCanAccept(mu, out)) {
    if (intervalMode(self) || signalMode(self)) {
      // A successful pre-check is not a hand-over: an accept hook can refuse,
      // or a Processing attachment can defer the outgoing transfer.
      self.local.pending = mu;
      if (self.transfer(mu, out) === 'moved') self.local.pending = null;
    } else {
      self.local.pending = null;
      self.transfer(mu, out);
    }
  } else {
    self.local.pending = mu;
  }
}

/**
 * Pose path (plan-638): the source lies ON its belt (`contained` link) and the
 * pre-check said `ready`. The held MU (or a fresh one) is handed over AT the
 * spawn pose; `pending` is kept until the synchronous result says the target
 * owns it (Gate R2-2). The re-entrancy lock covers exactly this attempt
 * (Gate R2-3): a wake that arrives inside it returns at once and waits for the
 * next wake / heartbeat.
 */
function poseEmit(self: RV.Self<SourceLocal>, out: RV.Port | undefined): void {
  const l = self.local;
  l.emitting = true;
  try {
    const mu: RV.MU = l.pending ?? spawnCounted(self);
    l.pending = mu;
    const r = self.transferAtPose(mu);
    if (r.ok) {
      l.pending = null;
    } else if (r.reason === 'pose-unsupported' || r.reason === 'async-accept') {
      // The target changed its mind after the pre-check: standard transfer.
      reportPoseFallback(self, r.reason);
      standardEmit(self, mu, out);
    }
    // refused / rolled-back / no-pose / no-target: the MU stays pending and is
    // retried on the next wake, on the path the pre-check then names.
  } finally {
    l.emitting = false;
  }
}

/**
 * Emit ONE part downstream IFF the successor can take it right now: flush a held MU
 * (ZPA) or mint a fresh one, and transfer; if the successor is still full, hold it
 * (at most one) and wait. Shared by `onGenerate` (heartbeat safety net) and
 * `onDownstreamReady` (the ASAP demand pull) so both follow identical, no-flood
 * semantics — the source only ever spawns when nothing is pending.
 *
 * With `AutomaticGeneration` (the default) the DES source has NO production rate: it
 * is purely demand-driven and emits the instant the successor frees, throttled only
 * by the line itself. `AutomaticGeneration=false` disables automatic spawning, unless
 * `Interval > 0` (interval mode: one MU per Interval, see {@link intervalMode}).
 *
 * plan-638: a source lying ON its belt checks FIRST (`self.poseReadiness()`):
 * `blocked` → spawn nothing, wait; `ready` → hand over at the spawn pose;
 * `fallback` → the standard path below, unchanged.
 */
function emitIfDownstreamFree(self: RV.Self<SourceLocal>, mint: boolean): void {
  if (self.prop['AutomaticGeneration'] === false && !intervalMode(self) && !signalMode(self)) return;
  if (self.local.emitting) return; // re-entrant wake inside a pose attempt (R2-3)
  if (!mint && !self.local.pending) return; // interval mode: a wake only flushes the held MU
  if (!self.local.pending && self.prop['LimitNumber'] === true &&
    self.local.generated >= Number(self.prop['MaxNumberMUs'])) return;
  const out = self.outputs()[0];
  const readiness = self.poseReadiness();
  if (readiness.state === 'blocked') return;
  if (readiness.state === 'ready') {
    poseEmit(self, out);
    return;
  }
  reportPoseFallback(self, readiness.reason);
  // Re-entrancy lock for the standard hand-over too: a successor that frees
  // its slot INSIDE the transfer (a sink consumes on accept) wakes this source
  // synchronously via onDownstreamReady. Without the lock that wake emitted
  // again from inside the transfer — Source → Sink recursed until 'Maximum
  // call stack size exceeded' (2026-10-26). The nested wake is dropped; the
  // heartbeat (onGenerate, every generation interval) emits the next part, so
  // a zero-time successor runs at the source's interval instead of infinitely
  // fast.
  const l = self.local;
  l.emitting = true;
  try {
    const mu: RV.MU = l.pending ?? spawnCounted(self);
    standardEmit(self, mu, out);
  } finally {
    l.emitting = false;
  }
}

function spawnCounted(self: RV.Self<SourceLocal>): RV.MU {
  const mu = self.spawn();
  self.local.generated++;
  return mu;
}

const def = {
  // Any placed asset whose name contains "Source": Source, PartSource, …
  type: 'Source' as const,
  kind: 'source' as const,
  description: 'Source that spawns parts (MUs) and feeds them into the line.',
  mcpDocs:
    'Start of a material-flow line: spawns MUs (pallets/boxes) at an interval and pushes them ' +
    'onto the connected conveyor. Place it at the head of a run (snap it to a conveyor input). ' +
    'Spawn rate / part template / automatic generation are config fields.',
  // engine-owned, plan-2667 D9 alpha
  models: ['*Source*'],
  // Spawn config — the SAME field names the engine RVSource consumes. This
  // behavior is inert:true (no continuous fixedUpdate) and only the `des` block
  // reads them (generationInterval → self.prop['Interval']); the LIVE spawn driver
  // is the engine RVSource component (its own editable "Source" inspector section).
  // Editing these on the SourceBehavior marker has NO live effect and would
  // duplicate/contradict the real Source section, so all are scope:'des'
  // (read-only, "(DES)" tag) — edit the live values in the Source section instead.
  schema: {
    ArrivalDistribution: { type: 'enum' as const, enumMap: { Constant: 'Constant', Exponential: 'Exponential' }, default: 'Constant', scope: 'des' as const },
    LimitNumber:         { type: 'boolean' as const, default: false, scope: 'des' as const },
    MaxNumberMUs:        { type: 'number' as const, default: 1, scope: 'des' as const },
    AutomaticGeneration: { type: 'boolean' as const, default: true, scope: 'des' as const },
    Interval:            { type: 'number' as const,  default: 0, aliases: ['SpawnInterval'], scope: 'des' as const },
    GenerateIfDistance:  { type: 'number' as const,  default: 300, aliases: ['SpawnDistance'], scope: 'des' as const },
    ThisObjectAsMU:      { type: 'string' as const,  default: '', scope: 'des' as const },
    // The engine RVSource slot (PLC output read by the model): bound = one MU per rising edge, also in DES.
    SourceGenerate:      { type: 'componentRef' as const, signal: 'PLCOutputBool' as const, scope: 'des' as const },
  },

  // Per-instance DES state slot (pending MU for ZPA back-pressure).
  state: (): SourceLocal => ({ generated: 0, pending: null, emitting: false, generateAddress: null, signalWasOn: false, signalSub: null, serving: false, poseFallbackReported: [] }),

  // Mode-agnostic init: clear the held MU so a Reset-on-Switch / DESRunner.start
  // begins fresh (self.local persists across start, only setup re-runs).
  setup(self: RV.Self<SourceLocal>): void {
    self.local.generated = 0;
    self.local.pending = null;
    self.local.emitting = false;
    self.local.poseFallbackReported = [];
    // The arrival-clock keys exist only while Interval mode runs (OnDemand prop unchanged).
    delete self.prop[ARRIVAL_DUE];
    delete self.prop[ARRIVAL_RETRY];
    delete self.prop[OPEN_REQUESTS];
    // Signal mode (DES): subscribe once per bind to the SourceGenerate signal; its level now is the baseline (true = one start request, below).
    self.local.generateAddress = generateAddressOf(self.prop['SourceGenerate']);
    self.local.serving = false;
    const store = (self.viewer as { signalStore?: GenerateStore | null } | null)?.signalStore;
    const address = self.local.generateAddress;
    self.local.signalWasOn = !!address && store?.getByPath?.(address) === true;
    // A level already true at the start is ONE edge (as in the continuous RVSource): record the open request
    // here; the start kick (`des.onGenerate`, run after every setup so the successors are bound) serves it.
    // A snapshot restore never runs setup (it applies the restored `__sourceOpenRequests` / `pending`).
    if (self.mode === 'des' && self.local.signalWasOn && !isDesRestoring()) self.prop[OPEN_REQUESTS] = 1;
    if (self.mode === 'des' && address && store?.subscribeByPath && !self.local.signalSub) {
      self.local.signalSub = store.subscribeByPath(address, v => sourceDesModes().onGenerateSignal(self, v));
    }
  },

  teardown(self: RV.Self<SourceLocal>): void {
    self.local.signalSub?.();
    self.local.signalSub = null;
  },

  // ── Continuous adapter — INERT. The engine RVSource owns continuous spawning. ──
  // No fixedUpdate (no double-spawn on the default path) — guaranteed by
  // `inert:true`. See the file header "double-spawn guard".
  continuous: {},

  // ── DES adapter — event-driven generation with ZPA back-pressure (DESRunner) ──
  des: {
    /**
     * Emit ONE MU when the line can take it (ZPA pull), then re-arm a heartbeat.
     * Together with `onDownstreamReady` this makes the DES source demand-driven
     * (AutomaticGeneration → no production rate, see `emitIfDownstreamFree`). The
     * heartbeat is ONLY a deadlock-safety net for a missed one-shot wake — NOT the
     * cadence; `onDownstreamReady` drives normal generation. The source sits in the
     * band's `previousComponents`, so the band's `releaseMU` reaches it here.
     * In interval mode (`AutomaticGeneration=false`, `Interval>0`) the arrival clock replaces both:
     * see `onArrivalEvent` — no heartbeat mints a unit.
     */
    onGenerate(self: RV.Self<SourceLocal>): void {
      // Signal mode: only a release-only retry arrives here; requests are served by the edge / the API call.
      if (signalMode(self)) {
        if (self.prop[ARRIVAL_RETRY] === self.now) delete self.prop[ARRIVAL_RETRY];
        sourceDesModes().serveRequests(self);
        return;
      }
      // Interval mode (DES gap #10): the arrival clock; otherwise a heartbeat.
      if (intervalMode(self)) { sourceDesModes().onArrivalEvent(self); return; }
      emitIfDownstreamFree(self, true);
      self.in(generationInterval(self), 'Generate', null); // heartbeat safety net
    },

    /**
     * ASAP pull (the PRIMARY driver of automatic generation): the successor reported
     * free space → emit the next part IMMEDIATELY (flush a held one, or mint+transfer
     * a fresh one), not on the next heartbeat tick. This is what makes the DES source
     * demand-driven with no production rate — a new part appears the instant the line
     * can take it. The line's own capacity (1 part per conveyor) is the only
     * throttle. No-op while the successor is still full. In interval
     * mode it only hands over the held unit and never mints one.
     */
    onDownstreamReady(self: RV.Self<SourceLocal>): void {
      if (signalMode(self)) { sourceDesModes().serveRequests(self); return; }
      // Interval mode: the freed successor takes the held MU, but no new one is minted early.
      if (intervalMode(self)) { sourceDesModes().releaseArrival(self); return; }
      emitIfDownstreamFree(self, true);
    },
  },
};

/**
 * Source — inert material-flow generator (factory-built). The continuous bind
 * stamps the inspector badge and runs setup, but `inert:true` registers NO
 * fixedUpdate — the engine RVSource (constructed from rv_extras) remains the sole
 * continuous spawn driver.
 */
// What the DES modes call back into (they must not import this file: loading it registers the behaviour).
setSourceDesHost({ emitIfDownstreamFree, spawnCounted, generationInterval, intervalMode, signalMode });

const SourceBehavior = defineLibraryComponent(def, { inert: true });

export default SourceBehavior;
