// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 *  1. three pallet rounds — the ordered event sequence per station (no timestamps): every
 *     non-servo output both versions write (grippers, stoppers, index lifts, gates, laser mark,
 *     camera triggers ...), the InHome/InWork edges of the nine servo axes and the camera
 *     OK/NOK results. Parallel stations may interleave differently (their travel times differ),
 *     so the sequences are compared per station group, never across groups.
 *  3. first tick and simulation reset are jump-free (every converted drive at its start position).
 */

import { describe, expect, it } from 'vitest';
import { SERVO_AXES, convertedStartDeviations } from './helpers/laserwelding-versions';
import { describeEquivalenceRecording, DT, PRODUCTION, recordings, countOf, sequenceDiffs, tailOf, TAIL, WINDOW, SEQUENTIAL, type Recording } from './helpers/laserwelding-equivalence-harness';

describeEquivalenceRecording((eq) => {
  const { ver, T, rec, v, store, sig, pallets, driveOf, tick, primeRecorder, cumulative, parkedBefore } = eq;

  // ── 3a. the first tick is jump-free (nothing ticked yet: the simulation loop is paused) ──

  it('first tick is jump-free: every converted drive and setpoint stays at its start position', () => {
    expect(convertedStartDeviations(driveOf, (n) => store().get(n), ver.motion), 'at load').toEqual([]);
    // The ST needs scans to power the axes and issue the first Execute — a jump to the park target
    // (Home) would be >= 7 mm, the first acceleration step of the profile is < 0.3 mm.
    v()._tickOnce(DT);
    expect(convertedStartDeviations(driveOf, (n) => store().get(n), ver.motion, 1), 'after the first tick (1 mm)').toEqual([]);
  });

  // ── 1. three pallet rounds: the ordered events per station ────────────────

  it('three pallet rounds in commissioning mode: ordered events per station recorded', () => {
    // From the fresh load (the reset is exercised in laserwelding-motion-v2-equivalence-takeover-reset.test.ts): same start for V1 and V2.
    tick(2); // past the cold start: the first scans only initialise the lamps/outputs
    rec.groups = {};
    rec.chains = {};
    rec.cycles = {};
    for (const k of Object.keys(cumulative)) delete cumulative[k];
    primeRecorder();
    for (const unit of PRODUCTION) parkedBefore[unit] = sig(`SIM_Parked_${unit}`);
    eq.recordingRounds = true;
    const names = pallets().map((m) => m.getName()).sort();
    expect(names.length).toBe(14);
    // One round = every pallet passes Stopper02 (directly before Lift01) once.
    const passes: Record<string, number> = Object.fromEntries(names.map((p) => [p, 0]));
    let lastDetect = sig('FG_TS_Stopper02_B_Detect');
    const t0 = eq.simTime;
    while (!Object.values(passes).every((n) => n >= 3)) {
      if (eq.simTime - t0 > 1800) throw new Error(`three rounds not reached in 1800 s: ${JSON.stringify(passes)}`);
      tick(DT);
      const d = sig('FG_TS_Stopper02_B_Detect');
      if (d && !lastDetect) {
        const at = pallets().find((m) => m.aabb.min.y < 0.6 && Math.abs(m.aabb.min.x - 2.745) < 0.03);
        if (at) passes[at.getName()]++;
      }
      lastDetect = d;
    }
    rec.rounds = 3;
    eq.recordingRounds = false;
    rec.roundGroups = structuredClone(rec.groups);
    rec.roundChains = structuredClone(rec.chains);
    expect(pallets().map((m) => m.getName()).sort(), 'same 14 pallet identities').toEqual(names);
    const sizes = Object.fromEntries(Object.entries(rec.groups).map(([g, e]) => [g, e.length]));
    console.log(`[equivalence ${ver.id}] 3 rounds at sim ${(eq.simTime - t0).toFixed(0)} s; events per group ${JSON.stringify(sizes)}`);
    // Every servo axis actually moved in these rounds (an end-position edge pair at least).
    for (const a of SERVO_AXES) {
      const all = Object.values(rec.groups).flat();
      expect(all.filter((e) => e.startsWith(`${a.prefix}_InWork=`)).length, `${a.name} reached work`).toBeGreaterThanOrEqual(3);
      expect(all.filter((e) => e.startsWith(`${a.prefix}_InHome=`)).length, `${a.name} left/reached home`).toBeGreaterThanOrEqual(3);
    }
  }, T(600_000));


});

describe('plan-2324 equivalence: V1 and V2 behave the same', () => {
  const v1 = (): Recording => recordings.V1!;
  const v2 = (): Recording => recordings.V2!;

  it('three rounds: the sequential step chains run the same ordered event sequence (no timestamps)', () => {
    const diffs: string[] = [];
    const stats: string[] = [];
    for (const c of SEQUENTIAL.filter((c) => !c.startsWith('Modes.'))) {
      const src = c.startsWith('Modes.') ? 'chains' : 'roundChains';
      const a = v1()[src][c] ?? [];
      const b = v2()[src][c] ?? [];
      if (a.length === 0 || b.length === 0) { diffs.push(`${c}: no events (V1 ${a.length}, V2 ${b.length})`); continue; }
      const r = sequenceDiffs(c, a, b, WINDOW, tailOf(Math.max(a.length, b.length)));
      diffs.push(...r.diffs);
      stats.push(`${c} ${a.length}/${b.length} shift<=${r.maxShift}`);
    }
    const all = [...new Set([...Object.keys(v1().chains), ...Object.keys(v2().chains)])].sort()
      .map((c) => `${c} ${(v1().chains[c] ?? []).length}/${(v2().chains[c] ?? []).length} shift<=${sequenceDiffs(c, v1().chains[c] ?? [], v2().chains[c] ?? [], WINDOW, 1e9).maxShift}`);
    console.log(`[equivalence] sequential chains (events V1/V2, max shift): ${stats.join(' | ')}`);
    console.log(`[equivalence] ALL chains (events V1/V2, max shift): ${all.join(' | ')}`);
    expect(diffs, diffs.join(' || ')).toEqual([]);
  });

  it('three rounds: after every completed cycle of a production unit both versions ran the same steps (cumulative events per chain)', () => {
    const chains = [...new Set([...Object.keys(v1().cycles), ...Object.keys(v2().cycles)])].sort();
    expect(chains.length, 'chains with completed cycles').toBeGreaterThanOrEqual(7);
    const diffs: string[] = [];
    const stats: string[] = [];
    for (const c of chains) {
      const a = v1().cycles[c] ?? [], b = v2().cycles[c] ?? [];
      const n = Math.min(a.length, b.length);
      stats.push(`${c} ${a.length}/${b.length} cycles`);
      if (n < 20) { diffs.push(`${c}: only ${a.length} (V1) / ${b.length} (V2) completed cycles recorded`); continue; }
      // The cycle count the versions finish with differs by the cut-off tail; every cycle both completed is compared.
      // The recheck loops of the station ST (SP4a.. "back to WaitRelease") re-evaluate sensor states, so a
      // chain may repeat a step a few times more or less when the travel times differ: up to 6 % (at least 3).
      let worst = 0;
      for (let k = 0; k < n && diffs.length < 40; k++) {
        for (const e of new Set([...Object.keys(a[k]), ...Object.keys(b[k])])) {
          const x = a[k][e] ?? 0, y = b[k][e] ?? 0;
          worst = Math.max(worst, Math.abs(x - y));
          if (Math.abs(x - y) > Math.max(3, Math.ceil(0.06 * Math.max(x, y)))) diffs.push(`${c} after cycle ${k}: ${e} ${x}x (V1) / ${y}x (V2)`);
        }
      }
      stats[stats.length - 1] += ` max diff ${worst}`;
    }
    console.log(`[equivalence] cycles per chain (V1/V2): ${stats.join(' | ')}`);
    console.log(`[equivalence] cycle diffs: ${diffs.join(' || ')}`);
    expect(diffs, diffs.join(' || ')).toEqual([]);
  });

  it('three rounds: every station emits the same events as often (signal edges per station, cut-off tail aside)', () => {
    const groups = [...new Set([...Object.keys(v1().roundGroups), ...Object.keys(v2().roundGroups)])].sort();
    expect(groups.length).toBeGreaterThan(10);
    const diffs: string[] = [];
    for (const g of groups) {
      const ca = countOf(v1().roundGroups[g] ?? []), cb = countOf(v2().roundGroups[g] ?? []);
      for (const e of new Set([...ca.keys(), ...cb.keys()])) {
        const x = ca.get(e) ?? 0, y = cb.get(e) ?? 0;
        if (Math.abs(x - y) > TAIL) diffs.push(`${g} ${e}: V1 ${x}x / V2 ${y}x`);
      }
    }
    console.log(`[equivalence] event count diffs: ${diffs.join(' || ')}`);
    expect(diffs, diffs.join(' || ')).toEqual([]);
  });


});
