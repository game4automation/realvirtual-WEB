// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SimClockHub, createSimClock, type SimClockWorkerPort } from '../src/core/engine/rv-sim-clock';
import { createSimClockWorkerCore, type SimClockWorkerCommand } from '../src/core/engine/rv-sim-clock-worker';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';

function harness(interval = 4) {
  let now = 0, gen = 0;
  const port: SimClockWorkerPort = {
    onmessage: null, onerror: null, terminate() {},
    postMessage(command: SimClockWorkerCommand) { if (command.type === 'start') gen = command.gen; },
  };
  const hub = new SimClockHub(() => port, interval, () => {}, () => now);
  const loop = new SimulationLoop({ setAnimationLoop() {} });
  loop.wallClock = () => now / 1000;
  loop.stepClock = vi.fn(() => 0);
  loop.onFixedUpdate = vi.fn();
  const clock = createSimClock(() => loop.tickFromClock(), hub);
  loop.setClockSource(clock);
  loop.start();
  setClockPrimary(loop, true, { stepHz: 250, wakeMs: interval });
  return {
    hub, clock, loop,
    setNow(ms: number) { now = ms; },
    tick(age = 0, generation = gen) {
      port.onmessage?.({ data: [generation, performance.timeOrigin + now - age] });
    },
    dispose() { loop.stop(); clock.dispose(); hub.dispose(); },
  };
}

describe('clock overload protection', () => {
  it('drains an arbitrarily large stale queue without entering integration or timing a step', () => {
    const h = harness();
    try {
      h.setNow(1000);
      for (let i = 0; i < 20_000; i++) h.tick(100);
      expect(h.loop.onFixedUpdate).not.toHaveBeenCalled();
      expect(h.loop.stepClock).not.toHaveBeenCalled();
      expect(h.loop.clockTicks).toBe(0);
      expect(h.clock.staleTicksDropped).toBe(20_000);
      expect(h.loop.clockStatus.staleTicksDropped).toBe(20_000);
      expect(h.clock.staleTickRatio!()).toBe(1);
      h.tick();
      expect(h.loop.clockTicks).toBe(1);
      // The clamp leaves the usual one-step floating-point remainder at 250 Hz.
      expect(h.loop.onFixedUpdate).toHaveBeenCalledTimes(24);
      expect(h.loop.lostSimSeconds).toBeCloseTo(0.9, 9);
      expect(24 / 250 + h.loop.accumulatorSeconds + h.loop.lostSimSeconds).toBeCloseTo(1, 9);
    } finally { h.dispose(); }
  });

  it.each([[1, 10], [4, 10], [16, 40]])('discards only ticks older than the %i ms cadence age limit (%i ms)', (interval, limit) => {
    const h = harness(interval);
    try {
      h.setNow(100);
      h.tick(limit);
      expect(h.loop.clockTicks).toBe(1);
      h.setNow(120);
      h.tick(limit + 0.01);
      expect(h.loop.clockTicks).toBe(1);
      expect(h.clock.staleTicksDropped).toBe(1);
      h.tick(100, -1); // old generations are neither work nor overload evidence
      expect(h.clock.staleTicksDropped).toBe(1);
      expect(h.clock.staleTickRatio!()).toBe(0.5);
    } finally { h.dispose(); }
  });

  it('uses the main-thread wall clock for integration, never the worker stamp', () => {
    const h = harness();
    try {
      h.setNow(8);
      h.tick(5); // worker stamp at 3 ms, main-thread integration at 8 ms
      expect(h.loop.onFixedUpdate).toHaveBeenCalledTimes(2);
      expect(h.loop.accumulatorSeconds).toBe(0);
    } finally { h.dispose(); }
  });

  it('counts bursts exactly and expires overload evidence after one second', () => {
    const h = harness();
    try {
      h.setNow(100);
      for (let i = 0; i < 5000; i++) h.tick(20);
      for (let i = 0; i < 20_000; i++) h.tick();
      expect(h.clock.staleTickRatio!()).toBe(0.2);
      h.tick(20);
      expect(h.clock.staleTickRatio!()).toBeGreaterThan(0.2);
      h.setNow(1100);
      expect(h.clock.staleTickRatio!()).toBe(0);
      expect(h.clock.staleTicksDropped).toBe(5001);
    } finally { h.dispose(); }
  });

  it('reuses the worker tuple while postMessage clones distinct generations and timestamps', () => {
    let fire: (() => void) | undefined, now = 100;
    const references: unknown[] = [], messages: unknown[] = [];
    const handle = createSimClockWorkerCore(message => {
      references.push(message);
      messages.push(structuredClone(message));
    }, { setInterval(cb) { fire = cb; return 1; }, clearInterval() { fire = undefined; } }, () => now);
    handle({ type: 'start', intervalMs: 4, gen: 1 });
    fire!(); now = 104; fire!();
    handle({ type: 'start', intervalMs: 16, gen: 2 });
    now = 120; fire!();
    expect(references[0]).toBe(references[1]);
    expect(references[1]).toBe(references[2]);
    expect(messages).toEqual([[1, 100], [1, 104], [2, 120]]);
  });
});
