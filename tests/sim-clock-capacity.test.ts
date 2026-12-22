// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a (finding 9, §9 `sim-clock-capacity`) — capacity at high step rates.
 *
 * Normal main-thread blocks of 120 ms and 250 ms at all five rates, through both
 * entries (rendered frames and the background clock):
 *  - no catch-up burst: one block never runs more than `maxSubSteps` fixed updates,
 *    and `maxSubSteps` covers the whole clamp window (0.1 s) at every rate, so the
 *    first 100 ms of a block are integrated in full;
 *  - the loss is accounted: the part above the clamp is booked as `clampedSeconds`
 *    (freeze / long block), nothing is silently dropped as backlog;
 *  - steady 1000 Hz from a 16 ms worker wake-up integrates real time (the wake
 *    frequency is not the step, NFR).
 */

import { describe, expect, it } from 'vitest';
import { FRAME_TIME_CLAMP_SECONDS, SimulationLoop } from '../src/core/engine/rv-simulation-loop';

const RATES = [60, 100, 250, 500, 1000] as const;

function harness(hz: number) {
  let cb: ((t: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: (fn) => { cb = fn; } });
  let wall = 0;
  loop.wallClock = () => wall;
  loop.setFixedTimeStepHz(hz);
  const perBlock: number[] = [];
  let current = 0;
  loop.onFixedUpdate = () => { current++; };
  loop.start();
  const block = (fn: () => void) => { current = 0; fn(); perBlock.push(current); };
  return {
    loop, perBlock,
    frame(ms: number) { block(() => { wall = ms / 1000; cb!(ms); }); },
    clock(ms: number) { block(() => { wall = ms / 1000; loop.tickFromClock(); }); },
  };
}

describe('capacity: blocks of 120 / 250 ms at every rate (rendered frames)', () => {
  for (const hz of RATES) {
    for (const blockMs of [120, 250]) {
      it(`${hz} Hz, ${blockMs} ms block: no burst, loss booked as clamp`, () => {
        const h = harness(hz);
        h.frame(0);
        let t = 0;
        for (let i = 0; i < 30; i++) { t += 1000 / 60; h.frame(t); }
        const before = { clamped: h.loop.clampedSeconds, backlog: h.loop.droppedBacklogSeconds };
        t += blockMs;
        h.frame(t);
        const blockSteps = h.perBlock[h.perBlock.length - 1];
        // The clamp window is integrated in full, never more.
        expect(blockSteps).toBeLessThanOrEqual(h.loop.maxSubSteps);
        expect(blockSteps).toBeGreaterThanOrEqual(Math.floor(FRAME_TIME_CLAMP_SECONDS * hz) - 1);
        expect(h.loop.clampedSeconds - before.clamped).toBeCloseTo(blockMs / 1000 - FRAME_TIME_CLAMP_SECONDS, 9);
        expect(h.loop.droppedBacklogSeconds - before.backlog).toBeLessThan(1 / hz + 1e-9);
        // The next normal frame is a normal frame again (no carried backlog).
        t += 1000 / 60;
        h.frame(t);
        expect(h.perBlock[h.perBlock.length - 1]).toBeLessThanOrEqual(Math.ceil(hz / 60) + 1);
        for (const n of h.perBlock) expect(n).toBeLessThanOrEqual(h.loop.maxSubSteps);
        h.loop.stop();
      });
    }
  }
});

describe('capacity: background clock at 1000 Hz', () => {
  it('a 16 ms wake-up integrates real time (≈16 steps per tick), lossless', () => {
    const h = harness(1000);
    h.frame(0);
    let t = 200; // past the stall threshold: the clock drives
    h.clock(t);
    h.perBlock.length = 0;
    const lostBefore = h.loop.lostSimSeconds;
    let steps = 0;
    for (let i = 0; i < 600; i++) { t += 16; h.clock(t); }
    for (const n of h.perBlock) { steps += n; expect(n).toBeLessThanOrEqual(17); }
    expect(Math.abs(steps - 600 * 16)).toBeLessThanOrEqual(1);
    expect(h.loop.lostSimSeconds - lostBefore).toBe(0);
    expect(h.loop.clockStatus).toMatchObject({ source: 'worker', targetHz: 1000, maxSubSteps: 100 });
    h.loop.stop();
  });

  for (const blockMs of [120, 250]) {
    it(`a ${blockMs} ms main-thread block under the clock: no burst, loss accounted`, () => {
      for (const hz of RATES) {
        const h = harness(hz);
        h.frame(0);
        let t = 200;
        h.clock(t);
        for (let i = 0; i < 20; i++) { t += 16; h.clock(t); }
        const before = h.loop.lostSimSeconds;
        t += blockMs;
        h.clock(t);
        const n = h.perBlock[h.perBlock.length - 1];
        expect(n, `${hz} Hz`).toBeLessThanOrEqual(h.loop.maxSubSteps);
        expect(h.loop.lostSimSeconds - before, `${hz} Hz`)
          .toBeCloseTo(blockMs / 1000 - FRAME_TIME_CLAMP_SECONDS, 3);
        // A queued burst of ticks at the same instant integrates nothing more.
        h.clock(t); h.clock(t);
        expect(h.perBlock.slice(-2)).toEqual([0, 0]);
        h.loop.stop();
      }
    });
  }
});
