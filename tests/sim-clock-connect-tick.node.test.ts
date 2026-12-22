// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSimClock, SimClockHub, type SimClockWorkerPort } from '../src/core/engine/rv-sim-clock';
import { createSimClockWorkerCore, type SimClockWorkerCommand } from '../src/core/engine/rv-sim-clock-worker';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';

beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] }));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function harness(workerAvailable = true) {
  const commands: SimClockWorkerCommand[] = [];
  const port: SimClockWorkerPort = {
    onmessage: null, onerror: null,
    postMessage(command) { commands.push(command); core(command); },
    terminate() { core({ type: 'stop' }); },
  };
  const core = createSimClockWorkerCore(tick => port.onmessage?.({ data: structuredClone(tick) }),
    { setInterval, clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>) });
  const hub = new SimClockHub(() => workerAvailable ? port : null, 16, () => {});
  const loop = new SimulationLoop({ setAnimationLoop() {} });
  loop.wallClock = () => performance.now() / 1000;
  const steps = vi.fn();
  loop.onFixedUpdate = steps;
  const clock = createSimClock(() => loop.tickFromClock(), hub);
  clock.setConnectTickEnabled!(true);
  loop.setClockSource(clock);
  loop.start();
  setClockPrimary(loop, true, { stepHz: 250, wakeMs: 4 });
  let seq = 0;
  return {
    hub, loop, clock, commands, steps, port,
    tick(age = 0, sequence = seq++) { hub.receiveConnectTick(sequence, performance.timeOrigin + performance.now() - age); },
    dispose() { loop.stop(); clock.dispose(); hub.dispose(); },
  };
}

describe('SimClockHub CONNECT source', () => {
  it('switches sources, suspends the worker timer and measures only the active source', () => {
    const h = harness();
    try {
      expect(h.clock.source).toBe('worker');
      expect(h.hub.workerIntervalMs).toBe(4);
      h.tick();
      expect(h.hub.workerIntervalMs).toBe(0);
      expect(h.commands.at(-1)).toEqual({ type: 'stop' });
      for (let i = 0; i < 250; i++) { vi.advanceTimersByTime(4); h.tick(); }
      expect(h.steps.mock.calls.length).toBeGreaterThanOrEqual(249);
      expect(h.steps.mock.calls.length).toBeLessThanOrEqual(250);
      expect(h.loop.clockStatus).toMatchObject({ source: 'connect-tick', achievedWakeHz: 251, wakeCadenceHeld: true });
      const wakes = h.loop.clockTicks;
      const remainder = h.loop.accumulatorSeconds;
      vi.advanceTimersByTime(11);
      expect(h.clock.source).toBe('connect-tick');
      vi.advanceTimersByTime(1);
      expect(h.clock.source).toBe('worker');
      expect(h.hub.workerIntervalMs).toBe(4);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      expect(h.clock.wakeCadence!().achievedHz).toBeNull();
      vi.advanceTimersByTime(4);
      expect(h.loop.clockTicks).toBe(wakes + 1);
      expect(h.loop.clockStatus.source).toBe('worker');
      h.tick();
      expect(h.clock.source).toBe('connect-tick');
      expect(h.hub.workerIntervalMs).toBe(0);
    } finally { h.dispose(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps embeds and hybrid subscribers on their own worker cadence without double ticks', () => {
    const h = harness();
    const embedTick = vi.fn();
    const embed = createSimClock(embedTick, h.hub);
    embed.start();
    try {
      h.tick();
      expect(h.hub.workerIntervalMs).toBe(16);
      const gen = h.commands.filter(c => c.type === 'start').at(-1)!;
      for (let i = 0; i < 250; i++) { vi.advanceTimersByTime(4); h.tick(); }
      expect(embedTick).toHaveBeenCalledTimes(62);
      expect(h.loop.clockTicks).toBe(250);
      expect(embed.source).toBe('worker');
      // A worker event while CONNECT is healthy cannot enter the Realtime loop.
      h.port.onmessage?.({ data: [gen.type === 'start' ? gen.gen : -1, performance.timeOrigin + performance.now()] });
      expect(h.loop.clockTicks).toBe(250);
      h.clock.setConnectTickEnabled!(false);
      expect(h.hub.workerIntervalMs).toBe(4);
    } finally { embed.dispose(); h.dispose(); }
  });

  it('drops old wakes, accepts sequence gaps and uint wrap, and never uses wire time as dt', () => {
    const h = harness();
    try {
      h.tick(0, 0xffff_fffe);
      vi.advanceTimersByTime(7);
      h.tick(5, 0xffff_ffff);
      expect(h.steps).toHaveBeenCalledTimes(1);
      expect(h.loop.accumulatorSeconds).toBeCloseTo(0.003, 9);
      h.tick(0, 2); // wrap and a legitimate gap
      expect(h.clock.staleTicksDropped).toBe(0);
      const wakes = h.loop.clockTicks;
      h.tick(0, 2); h.tick(0, 1);
      expect(h.loop.clockTicks).toBe(wakes);
      vi.advanceTimersByTime(4);
      h.tick(11, 100);
      expect(h.loop.clockTicks).toBe(wakes);
      expect(h.clock.staleTicksDropped).toBe(1);
      h.tick(0, 101);
      expect(h.loop.accumulatorSeconds).toBeCloseTo(0.003, 9);
      h.hub.resetConnectTick();
      h.tick(0, 0); // a new socket restarts its sequence
      expect(h.clock.source).toBe('connect-tick');
    } finally { h.dispose(); }
  });

  it('ignores late ticks after disable/dispose and works with an inline transport without Workers', () => {
    const h = harness(false);
    try {
      h.tick(); vi.advanceTimersByTime(4); h.tick();
      expect(h.loop.clockStatus.source).toBe('connect-tick');
      expect(h.clock.running).toBe(true);
      expect(h.steps).toHaveBeenCalledTimes(1);
      h.clock.setConnectTickEnabled!(false);
      const wakes = h.loop.clockTicks;
      vi.advanceTimersByTime(4); h.tick();
      expect(h.loop.clockTicks).toBe(wakes);
    } finally { h.dispose(); }
    h.tick();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the primary step budget when a gateway tick follows a blocked main thread', () => {
    const h = harness();
    try {
      h.tick();
      vi.spyOn(performance, 'now').mockReturnValue(100);
      let cpuMs = 0;
      h.loop.stepClock = () => cpuMs;
      h.loop.onFixedUpdate = () => { cpuMs += 5; };
      h.tick();
      expect(cpuMs).toBe(15); // three whole steps, then the existing 12 ms budget yields
      expect(h.loop.clockPrimaryController!.budgetReached).toBe(true);
      expect(h.loop.clockStatus.source).toBe('connect-tick');
    } finally { vi.restoreAllMocks(); h.dispose(); }
  });
});
