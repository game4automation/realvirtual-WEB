// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Station.ts -- `defineMaterialFlow` for the processing Station (Plan 194 P5).
 *
 * Implements station timing (hold for a processing time,
 * then transfer downstream) via the unified `des` hooks. There is no clean
 * continuous Station behaviour today, so the `continuous` block is INERT and the
 * Station is DES-ONLY — it does nothing in the continuous (Realtime) runner.
 *
 * The scene binding supplies the adapter for this instance.
 */

import {
  defineMaterialFlow,
  type MaterialFlowDefinition,
} from '../../../core/material-flow/define-material-flow';
import type {
  MaterialFlowSelf,
  MU,
} from '../../../core/material-flow/material-flow-self';
import { reportWorkState } from '../../../core/material-flow/work-state';
import {
  worseGrade, tintMuVisual, type QualityGrade,
} from './quality-tracking';
import { adapterOfSelf } from '../des-self-adapter';
import { exponential } from '../../../core/rv-rng-distribution';

interface StationLocal {
  /** Resolved processing time (seconds) for the next MU. */
  processingTime: number;
  /** First-pass yield 0..1 of one test (1 = every test passes). */
  yield: number;
  /** Retests allowed after a failed test before the part is rejected. */
  maxRetests: number;
  /** Mean time between failures / to repair (s); mtbf 0 = never fails. */
  mtbf: number;
  mttr: number;
  stochasticFailures: boolean;
  warnedMissingRng?: boolean;
}

function failureDelay(self: StationSelf, mean: number, purpose: string): number {
  const rng = self.local.stochasticFailures ? self.rngFor(purpose) : null;
  return Math.max(0.001, rng ? exponential(rng, mean) : mean);
}

type StationSelf = MaterialFlowSelf<StationLocal>;

/** Read a numeric config from `self.prop` with a default. */
function num(self: StationSelf, key: string, def: number): number {
  const v = self.prop[key];
  return typeof v === 'number' ? v : def;
}

function configure(self: StationSelf): void {
  self.local.processingTime = num(self, 'ProcessingTime', 5);
  self.local.yield = Math.min(1, Math.max(0, num(self, 'FirstPassYield', 100) / 100));
  self.local.maxRetests = Math.max(0, Math.floor(num(self, 'MaxRetests', 1)));
  self.local.mtbf = Math.max(0, num(self, 'MTBF', 0));
  self.local.mttr = Math.max(0.001, num(self, 'MTTR', 600));
  self.local.stochasticFailures = self.prop.StochasticFailures !== false;
}

function resetQuality(self: StationSelf): void {
  Object.assign(self.prop, { qTests: 0, qFirstPass: 0, qUnits: 0, qRejects: 0 });
}

function resetStation(self: StationSelf): void {
  resetQuality(self);
  Object.assign(self.prop, { failed: false, failureStart: 0, mtbfPending: false });
}

function startMtbf(self: StationSelf): void {
  self.prop.mtbfPending = false;
  if (self.local.mtbf > 0) {
    self.in(failureDelay(self, self.local.mtbf, 'station:mtbf'), 'ProcessComplete', null, { failure: 'fail' });
  }
}

function offer(self: StationSelf, mu: MU): void {
  // A synchronous hand-off may already start the next station's visit.
  if (mu.prop) delete mu.prop.stationRetests;
  self.transfer(mu);
}

export const Station: MaterialFlowDefinition<StationSelf> = defineMaterialFlow<StationSelf>({
  type: 'Station',
  kind: 'station',
  authorable: true,   // addable in the asset editor (schema-complete)
  models: ['*Station*'],
  schema: {
    /** Name shown in statistics, badges and tooltips (empty = placement name). */
    Name: { type: 'string', default: '' },
    ProcessingTime: { type: 'number', unit: 's', default: 5.0, min: 0 },
    MaxCapacity: { type: 'number', integer: true, default: 1, min: 1 },
    /** Probability in % that one test passes (prototype quality model). 100 = no quality model. */
    FirstPassYield: { type: 'number', unit: '%', default: 100, min: 0, max: 100 },
    /** Retests of a failed part on this station before it is marked NOK. */
    MaxRetests: { type: 'number', integer: true, default: 1, min: 0 },
    /** Mean time between failures in s (0 = the station never fails). */
    MTBF: { type: 'number', unit: 's', default: 0, min: 0 },
    /** Mean time to repair in s. */
    MTTR: { type: 'number', unit: 's', default: 600, min: 0 },
    /** Draw failure and repair times exponentially (seeded) instead of the fixed means. */
    StochasticFailures: { type: 'boolean', default: true },
  },

  setup(self: StationSelf): void {
    configure(self);
    resetStation(self);
  },
  reset: resetStation,
  resetStat: resetQuality,

  // ── GETEILT: routing decision (mode-agnostic) ──
  logic: {
    /** Processing time for an MU (hook-overridable; ≥ 0.001 guard like C#-DES). */
    processingTimeFor(self: StationSelf): number {
      const t = self.local.processingTime;
      return t <= 0 ? 0 : Math.max(0.001, t);
    },
  },

  // ── ADAPTER continuous: INERT (no continuous Station behaviour) ──
  continuous: {
    // Intentionally empty — Station is DES-only. In the Realtime runner it does
    // not participate (documented above). No fixedUpdate, no setup side effects.
  },

  // ── ADAPTER des: hold for processing time, then transfer downstream ──
  des: {
    onGenerate(self: StationSelf): void {
      resetStation(self);
      startMtbf(self);
    },
    onRestore: configure,
    onResetStatistics: resetQuality,
    onResume(self: StationSelf): void {
      if (self.prop.mtbfPending) startMtbf(self);
      // The runner already resumed processing and retest events. Only a
      // finished part can have missed a downstream wakeup during the outage.
      for (const mu of self.mus.filter(part => part.isBlocked)) {
        // A synchronous release may have caused another retry already.
        if (mu.isBlocked && self.mus.includes(mu)) offer(self, mu);
      }
      reportWorkState(self);
    },
    onAccept(self: StationSelf, mu: MU): boolean {
      (mu.prop ??= {}).stationRetests = 0;
      self.setState('Working');
      const raw = self.local.processingTime;
      const t = raw <= 0 ? 0 : Math.max(0.001, raw);
      if (t === 0) {
        // Skip processing — transfer immediately.
        offer(self, mu);
      } else {
        self.in(t, 'ProcessComplete', mu);
      }
      reportWorkState(self);   // Working while it holds the part, Blocked/Empty after an immediate transfer
      return true;
    },
    onProcessComplete(self: StationSelf, mu: MU, data?: unknown): void {
      const failure = (data as { failure?: string } | null | undefined)?.failure;
      if (!mu && failure === 'fail') {
        const adapter = adapterOfSelf(self);
        if (!adapter) return;
        self.prop.failed = true;
        self.prop.failureStart = self.now;
        adapter.setFailureSource('station', true);
        // Schedule after the first freeze. Further sources never freeze again.
        self.in(failureDelay(self, self.local.mttr, 'station:mttr'), 'ProcessComplete', null, { failure: 'repair' });
        return;
      }
      if (!mu && failure === 'repair') {
        self.prop.failed = false;
        self.prop.failureStart = 0;
        // The last repair may call onResume synchronously.
        self.prop.mtbfPending = true;
        adapterOfSelf(self)?.setFailureSource('station', false);
        return;
      }
      if (!mu) return;
      if (self.local.yield < 1) {
        const prop = (mu.prop ??= {});
        const tries = typeof prop.stationRetests === 'number' ? prop.stationRetests : 0;
        if (tries === 0) self.prop.qUnits = num(self, 'qUnits', 0) + 1;
        self.prop.qTests = num(self, 'qTests', 0) + 1;
        const rng = self.rngFor('yield');
        if (!rng && !self.local.warnedMissingRng) {
          self.local.warnedMissingRng = true;
          console.warn('DES Station: no yield RNG available, assuming pass');
        }
        const pass = !rng || rng.next() < self.local.yield;
        if (pass && tries === 0) self.prop.qFirstPass = num(self, 'qFirstPass', 0) + 1;
        if (!pass && tries < self.local.maxRetests) {
          prop.stationRetests = tries + 1;
          self.in(Math.max(0.001, self.local.processingTime), 'ProcessComplete', mu);
          return;
        }
        const result: QualityGrade = pass ? (tries > 0 ? 'RETEST' : 'OK') : 'NOK';
        if (!pass) self.prop.qRejects = num(self, 'qRejects', 0) + 1;
        const grade = worseGrade(prop.quality, result);
        prop.quality = grade;
        tintMuVisual(mu.visual, grade);
      }
      offer(self, mu);
      if (self.currentLoad === 0) self.setState('Empty');
      reportWorkState(self);
    },
  },
});

export default Station;
