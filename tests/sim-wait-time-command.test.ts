// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createSimWaitCommandDescriptors, ensureSimWaitCommandRegistered } from '../src/core/hmi/sim-wait-command';
import { waitSimSeconds, SIM_WAIT_TIME_COMMAND, type SimWaitTimeResult } from '../src/core/testing/sim-wait-time-command';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

function setup() {
  const listeners = new Map<string, Set<() => void>>();
  const viewer = {
    simTime: 10, isSimulationPaused: false, simulationSpeed: 1,
    setSimulationPaused(_reason: string, paused: boolean) { this.isSimulationPaused = paused; },
    modes: { activeMode: 'hmi' },
    on: (event: string, cb: () => void) => {
      const set = listeners.get(event) ?? new Set<() => void>();
      listeners.set(event, set); set.add(cb);
      return () => { set.delete(cb); };
    },
  };
  const emit = (event: string) => { for (const cb of [...(listeners.get(event) ?? [])]) cb(); };
  const registry = new CommandRegistry();
  ensureSimWaitCommandRegistered(registry);
  const execute = (args: unknown) => registry.execute<SimWaitTimeResult>(SIM_WAIT_TIME_COMMAND, args, { origin: 'mcp', viewer: viewer as never });
  // The shared test viewer has no simTime/tick-start wiring; connect a small clock here.
  const tick = async (dt: number) => {
    await vi.advanceTimersByTimeAsync(dt * 1000);
    if (!viewer.isSimulationPaused) {
      viewer.simTime += viewer.simulationSpeed * dt;
      emit('simulation-tick-start');
    }
  };
  return { viewer, emit, registry, execute, tick };
}
afterEach(() => vi.useRealTimers());

describe('sim.waitTime', () => {
  it('counts simulation seconds, independent of wall-clock speed', async () => {
    vi.useFakeTimers();
    const { viewer, emit } = setup();
    const p = waitSimSeconds(viewer as never, { simSeconds: 5 });
    viewer.simTime = 14; emit('simulation-tick-start');
    let done = false; void p.then(() => { done = true; });
    await Promise.resolve(); expect(done).toBe(false);
    viewer.simTime = 15; emit('simulation-tick-start');
    expect(await p).toMatchObject({ met: true, reason: 'met', simTime: 15, waitedSimSeconds: 5, waitedMs: 0 });
  });

  it('times out while the connected simulation clock is paused', async () => {
    vi.useFakeTimers();
    const { viewer, tick } = setup();
    viewer.setSimulationPaused('user', true);
    const p = waitSimSeconds(viewer as never, { simSeconds: 1 });
    await tick(20);
    expect(await p).toMatchObject({ reason: 'timeout', waitedSimSeconds: 0, timeoutSec: 20 });
  });

  it('pause consumes no simulation time and resume completes only the remaining duration', async () => {
    vi.useFakeTimers();
    const { viewer, tick } = setup();
    const p = waitSimSeconds(viewer as never, { simSeconds: 5 });
    const answer = vi.fn(); void p.then(answer);
    await tick(2);
    viewer.setSimulationPaused('user', true);
    await tick(3);
    expect(viewer.simTime).toBe(12); expect(answer).not.toHaveBeenCalled();
    viewer.setSimulationPaused('user', false);
    await tick(2);
    expect(answer).not.toHaveBeenCalled();
    await tick(1);
    expect(await p).toMatchObject({ reason: 'met', waitedSimSeconds: 5, waitedMs: 8000 });
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('time-lapse reaches the same simulation duration in less wall-clock time', async () => {
    vi.useFakeTimers();
    const results: SimWaitTimeResult[] = [];
    for (const speed of [1, 4]) {
      const { viewer, tick } = setup(); viewer.simulationSpeed = speed;
      const p = waitSimSeconds(viewer as never, { simSeconds: 4 });
      for (let i = 0; i < 4 / speed; i++) await tick(1);
      results.push(await p);
    }
    expect(results.map(r => r.waitedSimSeconds)).toEqual([4, 4]);
    expect(results.map(r => r.waitedMs)).toEqual([4000, 1000]);
    expect(results.every(r => r.met)).toBe(true);
  });

  it('keeps the requested simulation duration unchanged and caps only the wall-clock brake', async () => {
    vi.useFakeTimers();
    const { viewer, emit } = setup();
    const p = waitSimSeconds(viewer as never, { simSeconds: 9999, timeoutSec: 9999 });
    const answer = vi.fn(); void p.then(answer);
    viewer.simTime += 3600; emit('simulation-tick-start');
    await Promise.resolve(); expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await p).toMatchObject({ met: false, reason: 'timeout', waitedSimSeconds: 3600, timeoutSec: 60 });
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('refuses the old seconds spelling as a missing simSeconds argument', async () => {
    const { execute } = setup();
    expect(await execute({ seconds: 1 })).toMatchObject({ ok: false });
  });

  it.each([{}, { simSeconds: 0 }, { simSeconds: -1 }, { simSeconds: NaN }, { simSeconds: Infinity }, { simSeconds: '1' },
    { simSeconds: 1, timeoutSec: -1 }, { simSeconds: 1, timeoutSec: NaN }, { simSeconds: 1, timeoutSec: Infinity }, { simSeconds: 1, timeoutSec: '1' }])('refuses invalid arguments %j', async (args) => {
    const { execute } = setup();
    expect(await execute(args)).toMatchObject({ ok: false });
  });

  it.each([['model-cleared', 'model-changed'], ['model-loaded', 'model-changed'], ['simulation-reset', 'sim-reset']])('ends on %s', async (event, reason) => {
    const { viewer, emit } = setup();
    const p = waitSimSeconds(viewer as never, { simSeconds: 1 }); emit(event);
    expect(await p).toMatchObject({ met: false, reason });
  });

  it('supports abort without exposing cancellation through command arguments', async () => {
    const { viewer } = setup(); const controller = new AbortController();
    const p = waitSimSeconds(viewer as never, { simSeconds: 1 }, { signal: controller.signal });
    controller.abort(); expect(await p).toMatchObject({ reason: 'aborted' });
  });

  it('registers both reads idempotently and executes the lazy command', async () => {
    vi.useFakeTimers();
    const { registry, viewer, execute } = setup();
    ensureSimWaitCommandRegistered(registry);
    const descriptors = createSimWaitCommandDescriptors();
    expect(descriptors.map(d => d.id)).toEqual(['sim.waitFor', 'sim.waitTime']);
    for (const d of descriptors) expect(commandClassOf(d)).toBe('read');
    expect(descriptors[1].eagerImpl).toBeUndefined();
    expect(descriptors[1].argsSchema).toEqual({ simSeconds: 'number', timeoutSec: 'number' });
    const p = execute({ simSeconds: 1, timeoutSec: 0 });
    // Load the lazy implementation before advancing the fake emergency timer.
    await descriptors[1].impl!();
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ ok: true, value: { reason: 'timeout' } });
    expect(viewer.simTime).toBe(10);
  });
});
