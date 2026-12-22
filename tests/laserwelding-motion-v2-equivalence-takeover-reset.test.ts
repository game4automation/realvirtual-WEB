// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 *  3. first tick and simulation reset are jump-free (every converted drive at its start position).
 *  4. V2 only: PLC take-over powers every axis off and holds; the return completes the interrupted move.
 */

import { expect, it } from 'vitest';
import { BELTS, SERVO_AXES, convertedStartDeviations } from './helpers/laserwelding-versions';
import { getPlcRuntime } from '../src/core/plc-control';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { describeEquivalenceRecording, DT, TEST_PLC } from './helpers/laserwelding-equivalence-harness';

describeEquivalenceRecording((eq) => {
  const { ver, T, v, store, sig, driveOf, tick, until, plcRunning, connect, movedSince, midStroke } = eq;

  // ── 4. V2: PLC take-over holds, then continues the interrupted move ──────

  it('V2: PLC take-over mid-motion powers every axis off and holds; the return completes the retained Lift02 move and continues pallet flow', async (ctx) => {
    if (!ver.motion) {
      ctx.skip('V1 uses Drive_Cylinder/Drive_Simple and has no PLCopen MC_Power status; this take-over test applies only to V2 Motion.');
    }
    tick(30);
    // Lift02 returning to Work reproduces the lost-command review case: the V1 chain
    // restarts at step 0 after takeover without issuing this Work command again.
    const lift02 = SERVO_AXES[1];
    until(() => midStroke(lift02, 'work'), 300, 'Lift02 returning to Work');
    const interrupted = driveOf(lift02.name).currentPosition;
    const power = (name: string, program: string): SignalValue | undefined =>
      getPlcRuntime()!.program(program)!.watch().get(`pw${name}.Status`);
    const all = [...SERVO_AXES, ...BELTS];
    for (const a of all) expect(power(a.name, a.program), `${a.name} powered in simulation`).toBe(true);
    connect(); // a live PLC interface takes over: the virtual PLC steps aside
    tick(0.5);
    for (const a of all) expect(power(a.name, a.program), `${a.name} powered off after the take-over`).toBe(false);
    // Unconverted pneumatic gates retain their valve state and may finish their stroke.
    const snap = new Map(all.map((a) => [a.name, driveOf(a.name).currentPosition]));
    tick(3);
    expect(movedSince(snap), 'every axis holds after the take-over').toEqual([]);
    // The interface goes away (the model stays in PLC), then the operator switches back to Simulation.
    eq.viewer.connectionMode.interfaceDisconnected(TEST_PLC);
    expect(eq.viewer.connectionMode.state, "a lost connection holds PLC").toMatchObject({ mode: "PLC", connectionLost: true });
    eq.viewer.connectionMode.setMode("Simulation");
    until(() => sig(`${lift02.prefix}_InWork`), 5, 'Lift02 completes the retained move after return');
    expect(Math.abs(driveOf(lift02.name).currentPosition - lift02.work), 'Lift02 reaches its interrupted target').toBeLessThanOrEqual(0.5);
    expect(Math.abs(driveOf(lift02.name).currentPosition - interrupted), 'Lift02 actually continues travelling after return').toBeGreaterThan(10);
    for (const a of all) expect(power(a.name, a.program), `${a.name} powered again after the return`).toBe(true);
    // A powered but stranded axis must not pass by merely reporting Status = TRUE.
    until(() => !sig('FG_TS_Stopper04_B_Detect'), 60, 'Stopper04 clears before the next pallet');
    until(() => sig('FG_TS_Stopper04_B_Detect'), 300, 'next pallet reaches Stopper04 after takeover');
    until(() => sig('FG_TS_Lift02_B_Detect'), 60, 'next pallet transfers onto Lift02 after takeover');
    plcRunning();
  }, T(300_000));
  // ── 3b. the reset is jump-free ────────────────────────────────────────────

  it('simulation reset is jump-free: every converted drive AND setpoint is back at its start position (first tick after the reset does not jump)', async () => {
    tick(40); // run on, away from the start positions
    eq.viewer.resetSimulation();
    // Read synchronously: the state the reset restored (no tick between the reset and the read).
    expect(convertedStartDeviations(driveOf, (n) => store().get(n), ver.motion), 'after reset, before any tick').toEqual([]);
    await eq.plc.whenResetSettled();
    plcRunning();
    v()._tickOnce(DT);
    expect(convertedStartDeviations(driveOf, (n) => store().get(n), ver.motion, 1), 'first tick after the reset (1 mm)').toEqual([]);
  }, T(240_000));


});
