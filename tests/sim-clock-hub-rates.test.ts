// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2360 Phase 1 — wake interval per subscriber of the page-wide `SimClockHub`.
 * The worker runs at the smallest interval asked for; a subscriber with a larger
 * interval (an embed at 16 ms) is woken only on its own raster, so a main viewer
 * asking for 4 ms does not change the embed's cadence. Each source measures the
 * cadence it actually receives (`wakeCadence`), and `held` turns false when the
 * browser does not deliver the asked interval (Edge: 64 wakes/s for 4 ms).
 */

import { describe, expect, it } from 'vitest';
import {
  SIM_CLOCK_WAKE_MS,
  SimClockHub,
  createSimClock,
  type SimClockWorkerPort,
} from '../src/core/engine/rv-sim-clock';
import type { SimClockWorkerCommand } from '../src/core/engine/rv-sim-clock-worker';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';

class FakePort implements SimClockWorkerPort {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly sent: SimClockWorkerCommand[] = [];
  terminated = false;
  postMessage(message: SimClockWorkerCommand): void { this.sent.push(message); }
  terminate(): void { this.terminated = true; }
  lastStart(): { intervalMs: number; gen: number } | undefined {
    return [...this.sent].reverse().find((m) => m.type === 'start') as { intervalMs: number; gen: number } | undefined;
  }
  tick(nowMs: number): void { this.onmessage?.({ data: [this.lastStart()?.gen, performance.timeOrigin + nowMs] }); }
}

function fakeHub() {
  let nowMs = 0;
  const ports: FakePort[] = [];
  const hub = new SimClockHub(() => { const p = new FakePort(); ports.push(p); return p; },
    SIM_CLOCK_WAKE_MS, () => {}, () => nowMs);
  return {
    hub, ports,
    /** Advance the hub clock by `ms` and deliver one worker tick. */
    tickAfter(ms: number) { nowMs += ms; ports.at(-1)!.tick(nowMs); },
  };
}

describe('SimClockHub: wake interval per subscriber', () => {
  it('the worker runs at the smallest interval; the default stays 16 ms', () => {
    const { hub, ports } = fakeHub();
    const embed = createSimClock(() => {}, hub);
    embed.start();
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 16 });
    const main = createSimClock(() => {}, hub);
    main.setIntervalMs!(4);
    main.start();
    expect(ports).toHaveLength(1); // one worker, retuned
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 4 });
    expect(hub.workerIntervalMs).toBe(4);
    main.stop();
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 16 }); // back to the embed's raster
    embed.stop();
    expect(hub.workerAlive).toBe(false);
  });

  it('an embed keeps 16 ms while the main viewer asks for 4 ms', () => {
    const { hub, tickAfter } = fakeHub();
    let embedWakes = 0;
    let mainWakes = 0;
    const embed = createSimClock(() => embedWakes++, hub);
    const main = createSimClock(() => mainWakes++, hub);
    embed.start();
    main.setIntervalMs!(4);
    main.start();
    for (let i = 0; i < 250; i++) tickAfter(4); // 1 s of 4 ms worker ticks
    expect(mainWakes).toBe(250);
    expect(embedWakes).toBeGreaterThanOrEqual(61);
    expect(embedWakes).toBeLessThanOrEqual(63);
  });

  it('a stretched worker timer does not stretch the embed further (wall-time raster)', () => {
    const { hub, tickAfter } = fakeHub();
    let embedWakes = 0;
    const embed = createSimClock(() => embedWakes++, hub);
    const main = createSimClock(() => {}, hub);
    embed.start();
    main.setIntervalMs!(4);
    main.start();
    for (let i = 0; i < 64; i++) tickAfter(15.625); // the browser delivers 64/s only
    // Woken on nearly every tick (not every second one = 32/s), but the 16 ms raster holds:
    // 62.5/s, never more wake-ups than asked (review finding 5; before: 64).
    expect(embedWakes).toBeGreaterThanOrEqual(62);
    expect(embedWakes).toBeLessThanOrEqual(63);
  });

  it('review finding 5: an in-between worker cadence (4.8 ms) does not shift the 16 ms raster', () => {
    const { hub, tickAfter } = fakeHub();
    let embedWakes = 0;
    const embed = createSimClock(() => embedWakes++, hub);
    const main = createSimClock(() => {}, hub);
    embed.start();
    main.setIntervalMs!(4);
    main.start();
    // 10 s of 4.8 ms worker ticks: the tolerance may deliver early, never move the raster.
    for (let i = 0; i < 2084; i++) tickAfter(4.8);
    expect(embedWakes).toBeGreaterThanOrEqual(624); // 62.5 wakes/s
    expect(embedWakes).toBeLessThanOrEqual(627);
  });

  it('changing the interval while running retunes the worker with a new generation', () => {
    const { hub, ports, tickAfter } = fakeHub();
    let n = 0;
    const c = createSimClock(() => n++, hub);
    c.start();
    const gen16 = ports[0].lastStart()!.gen;
    const handler = ports[0].onmessage!;
    c.setIntervalMs!(4);
    expect(ports[0].lastStart()!.intervalMs).toBe(4);
    expect(ports[0].lastStart()!.gen).toBeGreaterThan(gen16);
    handler({ data: [gen16, performance.timeOrigin] }); // a tick queued at the old interval
    expect(n).toBe(0);
    tickAfter(4);
    expect(n).toBe(1);
    c.setIntervalMs!(null);
    expect(ports[0].lastStart()!.intervalMs).toBe(16);
    expect(hub.listenerInterval(() => {})).toBeNull();
  });

  it('review2 finding 3: a shortened interval applies at once while a faster subscriber holds the worker', () => {
    const { hub, tickAfter } = fakeHub();
    const fast = createSimClock(() => {}, hub);
    fast.setIntervalMs!(4);
    fast.start();
    const wakes: number[] = [];
    let t = 0;
    const slow = createSimClock(() => wakes.push(t), hub);
    slow.setIntervalMs!(1000);
    slow.start();
    t += 4; tickAfter(4); // first wake of the slow subscriber (due at 1004 ms on its old raster)
    expect(wakes).toEqual([4]);
    slow.setIntervalMs!(16); // worker minimum stays 4 ms: no retune
    for (let i = 0; i < 25; i++) { t += 4; tickAfter(4); } // 100 ms more
    // 16 ms raster from the last wake: 20, 36, 52, 68, 84, 100 (2 ms tolerance at 4 ms).
    expect(wakes.length).toBeGreaterThanOrEqual(6);
    expect(wakes[1] - wakes[0]).toBeLessThanOrEqual(16);
    fast.stop();
    slow.stop();
  });

  it('measures the achieved cadence and flags a cadence the browser does not hold', () => {
    const { hub, tickAfter } = fakeHub();
    const c = createSimClock(() => {}, hub);
    c.setIntervalMs!(4);
    c.start();
    expect(c.wakeCadence!()).toEqual({ intervalMs: 4, achievedHz: null, held: null }); // warming up
    for (let i = 0; i < 300; i++) tickAfter(4);
    const held = c.wakeCadence!();
    expect(held.achievedHz).toBeGreaterThanOrEqual(249);
    expect(held.achievedHz).toBeLessThanOrEqual(251);
    expect(held.held).toBe(true);
    // The browser falls to the 15.6 ms raster: after one window the flag drops.
    for (let i = 0; i < 128; i++) tickAfter(15.625);
    const lost = c.wakeCadence!();
    expect(lost.achievedHz).toBeGreaterThanOrEqual(63);
    expect(lost.achievedHz).toBeLessThanOrEqual(65);
    expect(lost.held).toBe(false);
    c.stop();
    expect(c.wakeCadence!()).toEqual({ intervalMs: 4, achievedHz: null, held: null });
  });

  it('the loop asks for its wake interval while the clock is primary and releases it after', () => {
    const { hub, ports, tickAfter } = fakeHub();
    const loop = new SimulationLoop({ setAnimationLoop: () => {} });
    const clock = createSimClock(() => loop.tickFromClock(), hub);
    loop.setClockSource(clock);
    loop.start();
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 16 });
    setClockPrimary(loop, true, { stepHz: 250, wakeMs: 4 });
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 4 });
    for (let i = 0; i < 200; i++) tickAfter(4);
    expect(loop.clockStatus).toMatchObject({ clockPrimary: true, wakeIntervalMs: 4, wakeCadenceHeld: true });
    setClockPrimary(loop, false);
    expect(ports[0].lastStart()).toMatchObject({ intervalMs: 16 });
    loop.stop();
    loop.setClockSource(null);
    clock.dispose();
  });
});
