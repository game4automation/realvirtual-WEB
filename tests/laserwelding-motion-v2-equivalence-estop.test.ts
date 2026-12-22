// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 *  2. E-stop while each servo axis is moving: the axis holds at once; E-stop released, BT6 Ack,
 *     BT4 Auto start: both versions continue with the same next events of that station.
 */

import { describe, expect, it } from 'vitest';
import { SERVO_AXES, eventGroup } from './helpers/laserwelding-versions';
import { describeEquivalenceRecording, DT, NEXT_EVENTS, NEXT_COMPARE, recordings, sequenceDiffs, tailOf, WINDOW, SEQUENTIAL, type Recording } from './helpers/laserwelding-equivalence-harness';

describeEquivalenceRecording((eq) => {
  const { ver, T, rec, sig, setSig, driveOf, tick, until, press, snapshotDrives, movedSince, midStroke, freshLoad, legStarts } = eq;

  // ── 2. E-stop while each servo axis moves ────────────────────────────────

  it('E-stop while each servo axis moves: it holds at once; E-stop released → BT6 → BT4 continues with the next station events', async () => {
    const failures: string[] = [];
    // Both legs of every axis: the stroke out to Work and the stroke back to Home. Every scenario starts
    // from a FRESH LOAD of the model and hits the FIRST leg of that kind: the same logical step in V1 and
    // V2 (the timing of the versions differs, the step sequence does not) and independent of the other
    // scenarios (a pallet round later the stations have different cycle counts).
    const scenarios = SERVO_AXES.flatMap((a) => (['work', 'home'] as const).map((leg) => ({ a, leg })));
    for (const { a, leg } of scenarios) {
      const key = `${a.name}:${leg}`;
      const legKey = `${a.prefix}:${leg}`;
      try {
        await freshLoad();
        until(() => {
          const travelling = midStroke(a, leg);
          const c = legStarts[legKey] ?? 0;
          if (c > 1) throw new Error(`the first leg of ${a.name} to ${leg} was missed (${c})`);
          return c === 1 && travelling;
        }, 900, `${a.name} first travel to ${leg}`);
        const group = eventGroup(`${a.prefix}_InHome`);
        // E-stop 1 pressed: the safety output falls (a few ticks), then every drive holds.
        setSig('i_SS_ESTOP1', false);
        let n = 0;
        while (sig('SIM_MotionEnable') && n++ < 10) tick(DT);
        expect(sig('SIM_MotionEnable'), `${a.name}: motion enable drops`).toBe(false);
        const atDisable = driveOf(a.name).currentPosition;
        tick(DT);
        const held = driveOf(a.name).currentPosition;
        rec.drift[key] = Math.abs(held - atDisable);
        const snap = snapshotDrives();
        tick(2, () => {
          const moved = movedSince(snap);
          if (moved.length) throw new Error(`${a.name}: drives moved during the E-stop: ${moved.join(',')}`);
        });
        expect(sig(`${a.prefix}_InHome`) || sig(`${a.prefix}_InWork`), `${a.name}: held between the end positions`).toBe(false);
        // Release → Ack (BT6) → Auto start (BT4): the same next events as V1.
        const mark = (rec.groups[group] ?? []).length;
        setSig('i_SS_ESTOP1', true);
        tick(DT * 3);
        press('BT6_Ack');
        expect(sig('SIM_FaultLatch'), `${a.name}: latch still set after Ack`).toBe(true);
        press('BT4_AutoStart', 0.2);
        expect(sig('SIM_FaultLatch'), `${a.name}: latch cleared by Auto start`).toBe(false);
        expect(sig('SIM_MotionEnable'), `${a.name}: motion enabled again`).toBe(true);
        until(() => (rec.groups[group] ?? []).length >= mark + NEXT_EVENTS, 400, `${a.name}: ${NEXT_EVENTS} station events after the restart`);
        rec.next[key] = rec.groups[group].slice(mark, mark + NEXT_EVENTS);
      } catch (err) {
        failures.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    console.log(`[equivalence ${ver.id}] E-stop drift (mm) in the tick after the disable: ${JSON.stringify(Object.fromEntries(Object.entries(rec.drift).map(([k, x]) => [k, Number(x.toFixed(3))])))}`);
    expect(failures, failures.join(' | ')).toEqual([]);
  }, T(900_000));
});

describe('plan-2324 equivalence: V1 and V2 behave the same', () => {
  const v1 = (): Recording => recordings.V1!;
  const v2 = (): Recording => recordings.V2!;

  it('E-stop in motion: both versions continue with the same next events per servo axis', () => {
    const bad: string[] = [];
    for (const a of SERVO_AXES) {
      for (const leg of ['work', 'home']) {
        const k = `${a.name}:${leg}`;
        const x = v1().next[k], y = v2().next[k];
        if (!x || !y) { bad.push(`${k}: no continuation recorded (V1 ${!!x}, V2 ${!!y})`); continue; }
        // The first NEXT_COMPARE events of each version are among the first NEXT_EVENTS of the other.
        for (const [from, to, label] of [[x, y, 'V1 in V2'], [y, x, 'V2 in V1']] as const) {
          const missing = from.slice(0, NEXT_COMPARE).filter((e) => !to.includes(e));
          if (missing.length) bad.push(`${k} ${label}: ${missing.join(',')}`);
        }
      }
    }
    console.log(`[equivalence] E-stop continuation diffs: ${bad.join(' || ')}`);
    expect(bad, bad.join(' || ')).toEqual([]);
  });

  it('E-stop scenarios: the Modes step chains run the same ordered event sequence (no timestamps)', () => {
    const diffs: string[] = [];
    const stats: string[] = [];
    for (const c of SEQUENTIAL.filter((c) => c.startsWith('Modes.'))) {
      // The Modes chains run only in the E-stop/reset scenarios: compared over the whole block; the
      // production chains over the three rounds (the scenarios reload and interrupt them differently).
      // In this file both versions record the same 18 E-stop scenarios.
      const src = c.startsWith('Modes.') ? 'chains' : 'roundChains';
      const a = v1()[src][c] ?? [];
      const b = v2()[src][c] ?? [];
      if (a.length === 0 || b.length === 0) { diffs.push(`${c}: no events (V1 ${a.length}, V2 ${b.length})`); continue; }
      const r = sequenceDiffs(c, a, b, WINDOW, tailOf(Math.max(a.length, b.length)));
      diffs.push(...r.diffs);
      stats.push(`${c} ${a.length}/${b.length} shift<=${r.maxShift}`);
    }
    console.log(`[equivalence] Modes sequential chains (events V1/V2, max shift): ${stats.join(' | ')}`);
    expect(diffs, diffs.join(' || ')).toEqual([]);
  });


});
