// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3b (V3, finding 12), §9 `des-outer-step` — the outer fixed step does
 * not change DES.
 *
 * `DESManager.CycleTime` is the DES truth: `CycleController` schedules `Core.Cycle` at
 * k·CycleTime in the event queue, the outer tick only drains the queue by wall dt and
 * writes the tweens (`lateTick`). The same run therefore produces the SAME event log
 * (event count, participant edges and targets, cycle samples, drive and MU state) at
 * 60, 250 and 1000 Hz, in Animated, Hybrid, FastForward and across mode switches.
 *
 * FastForward spends its main-thread slice (`FF_SLICE_MS`) once per loop BLOCK, not
 * per fixed step: driven through the real `SimulationLoop` at 1000 Hz, only the first
 * step of every block drains events (steps 2..N add no main-thread time).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDriveSpeedOverride } from '../../src/core/engine/rv-speed-override';
import { SimulationLoop, currentBlockSubstep } from '../../src/core/engine/rv-simulation-loop';
import { cycleBrowserWorld, END } from './cycle-browser-world';

afterEach(() => setDriveSpeedOverride(1));

type World = Awaited<ReturnType<typeof cycleBrowserWorld>>;
type Mode = 'animated' | 'hybrid2' | 'fastforward' | 'switches';
const RATES = [60, 250, 1000] as const;

const frame = (w: World, dt: number) => { w.runner.earlyTick(dt); w.runner.tick(dt); w.runner.lateTick(dt); };

/** Timed run to `to` with outer steps of 1/hz (the last one shortened to land exactly). */
function timedAt(w: World, to: number, multiplier: number, hz: number): void {
  w.runner.setSubMode(multiplier === 1 ? 'animated' : 'hybrid');
  w.runner.setMultiplier(multiplier);
  const dt = 1 / hz;
  for (let guard = 0; w.runner.renderClock < to && guard < 200_000; guard++) {
    frame(w, Math.min(dt, (to - w.runner.renderClock) / multiplier));
  }
  if (w.runner.renderClock !== to) throw new Error(`Timed run stopped at ${w.runner.renderClock}, expected ${to}`);
}

async function runAt(mode: Mode, hz: number) {
  const w = await cycleBrowserWorld({ seed: 2330 });
  try {
    await w.runner.whenCycleOwnersReady(); await w.runner.kpiSourcesReady();
    w.button.click();
    if (mode === 'animated') timedAt(w, END, 1, hz);
    else if (mode === 'hybrid2') timedAt(w, END, 2, hz);
    else if (mode === 'fastforward') {
      w.runner.setSubMode('fastforward');
      for (let guard = 0; !w.manager.isComplete && guard < 200_000; guard++) frame(w, 1 / hz);
    } else {
      timedAt(w, 5, 1, hz); timedAt(w, 10, 2, hz); timedAt(w, 15, 10, hz);
      if (!await w.runner.runFastForward({ untilSimTime: 20 })) throw new Error('FF switch failed');
      w.runner.setSubMode('step'); w.manager.resume();
      while (w.manager.nextModelEventTime <= 25) if (!w.runner.step()) throw new Error('Switch step stalled');
      timedAt(w, END, 1, hz);
    }
    if (w.runner.lastFfError) throw w.runner.lastFfError;
    return w.projection();
  } finally { w.dispose(); }
}

describe('DES event log is independent of the outer fixed step (plan-2330 3b)', () => {
  for (const mode of ['animated', 'hybrid2', 'fastforward', 'switches'] as const) {
    it(`${mode}: identical event log at 60 / 250 / 1000 Hz`, async () => {
      setDriveSpeedOverride(mode === 'animated' ? 1 : 2);
      const ref = await runAt(mode, RATES[0]);
      expect(ref.simTime).toBe(END);
      expect(ref.eventCount).toBeGreaterThan(0);
      expect(ref.participant.count).toBe(40);
      expect(ref.samples.length).toBe(301);
      for (const hz of RATES.slice(1)) {
        const got = await runAt(mode, hz);
        expect(got, `${mode} @ ${hz} Hz`).toEqual(ref);
      }
    }, 180_000);
  }
});

describe('FastForward spends its slice once per wall-clock block (plan-2330 3b, V3)', () => {
  it('1000 Hz through the real loop: only step 0 of each block drains, the result is unchanged', async () => {
    setDriveSpeedOverride(2);
    const ref = await runAt('fastforward', 60);
    const w = await cycleBrowserWorld({ seed: 2330 });
    try {
      await w.runner.whenCycleOwnersReady(); await w.runner.kpiSourcesReady();
      w.button.click();
      w.runner.setSubMode('fastforward');
      const drainedOn: number[] = [];
      const original = w.manager.processEvents.bind(w.manager);
      const spy = vi.spyOn(w.manager, 'processEvents').mockImplementation((batch: number) => {
        drainedOn.push(currentBlockSubstep());
        return original(batch);
      });
      let cb: ((t: number) => void) | null = null;
      const loop = new SimulationLoop({ setAnimationLoop: (fn) => { cb = fn; } });
      let wall = 0;
      loop.wallClock = () => wall;
      loop.setFixedTimeStepHz(1000);
      let steps = 0;
      loop.onFixedUpdate = (dt) => { steps++; frame(w, dt); };
      loop.start();
      cb!(0);
      let blocks = 0;
      for (let i = 1; i <= 600 && !w.manager.isComplete; i++) { wall = (i * 16) / 1000; cb!(i * 16); blocks++; }
      loop.stop();
      spy.mockRestore();
      expect(w.manager.isComplete).toBe(true);
      expect(steps).toBeGreaterThan(blocks * 10); // ~16 fixed steps per block
      expect(drainedOn.length).toBeGreaterThan(0);
      expect(drainedOn.every((k) => k === 0), 'every drain ran on the first step of its block').toBe(true);
      expect(w.projection()).toEqual(ref);
    } finally { w.dispose(); }
  }, 120_000);
});
