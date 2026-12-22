// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 1, finding 15 — lifecycle of the background simulation clock:
 * idempotent start/stop/dispose, stale ticks discarded, a start error is visible
 * (one console warning) and falls back to today's behaviour, and the worker is
 * terminated when the last subscriber leaves. One smoke case runs the REAL
 * worker in the browser.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SimClockHub,
  createSimClock,
  createSimClockWorker,
  simClockUnavailableMessage,
  type SimClockWorkerPort,
} from '../src/core/engine/rv-sim-clock';
import {
  createSimClockWorkerCore,
  type SimClockWorkerCommand,
  type SimClockWorkerTick,
} from '../src/core/engine/rv-sim-clock-worker';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { tickBarrier } from './helpers/tick-barrier';

class FakePort implements SimClockWorkerPort {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly sent: SimClockWorkerCommand[] = [];
  terminated = false;
  postMessage(message: SimClockWorkerCommand): void { this.sent.push(message); }
  terminate(): void { this.terminated = true; }
  /** Deliver a tick of the generation the last `start` carried (or `gen`). */
  tick(gen?: number): void {
    const start = [...this.sent].reverse().find((m) => m.type === 'start') as { gen: number } | undefined;
    this.onmessage?.({ data: [gen ?? start?.gen, performance.timeOrigin + performance.now()] });
  }
}

function fakeHub() {
  const ports: FakePort[] = [];
  const warnings: string[] = [];
  const hub = new SimClockHub(() => { const p = new FakePort(); ports.push(p); return p; }, 16, (m) => warnings.push(m));
  return { hub, ports, warnings };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('SimClockHub lifecycle', () => {
  it('starts one worker for many sources and terminates it with the last one', () => {
    const { hub, ports } = fakeHub();
    let a = 0, b = 0;
    const ca = createSimClock(() => a++, hub);
    const cb = createSimClock(() => b++, hub);
    ca.start(); ca.start(); cb.start();
    expect(ports).toHaveLength(1);
    expect(ports[0].sent[0]).toEqual({ type: 'start', intervalMs: 16, gen: 1 });
    expect(hub.listenerCount).toBe(2);
    ports[0].tick();
    expect([a, b]).toEqual([1, 1]);
    ca.stop(); ca.stop();
    ports[0].tick();
    expect([a, b]).toEqual([1, 2]);
    expect(ports[0].terminated).toBe(false);
    cb.stop();
    expect(hub.listenerCount).toBe(0);
    expect(hub.workerAlive).toBe(false);
    expect(ports[0].terminated).toBe(true);
    expect(ports[0].sent.at(-1)).toEqual({ type: 'stop' });
    expect(ports[0].onmessage).toBeNull();
  });

  it('discards ticks of an older generation and ticks after stop', () => {
    const { hub, ports } = fakeHub();
    let n = 0;
    const c = createSimClock(() => n++, hub);
    c.start();
    const first = ports[0];
    const handler = first.onmessage!;
    c.stop();
    handler({ data: [1, performance.timeOrigin + performance.now()] }); // already queued when stopped
    expect(n).toBe(0);
    c.start(); // new worker, new generation
    expect(ports).toHaveLength(2);
    expect(ports[1].sent[0]).toMatchObject({ type: 'start', gen: 3 });
    ports[1].tick(1); // stale generation
    expect(n).toBe(0);
    ports[1].tick();
    expect(n).toBe(1);
  });

  it('dispose is idempotent and final', () => {
    const { hub, ports } = fakeHub();
    let n = 0;
    const c = createSimClock(() => n++, hub);
    c.start();
    c.dispose(); c.dispose();
    expect(c.running).toBe(false);
    expect(ports[0].terminated).toBe(true);
    c.start();
    expect(c.running).toBe(false);
    expect(ports).toHaveLength(1);
    hub.dispose(); hub.dispose();
    const late = createSimClock(() => n++, hub);
    late.start();
    expect(late.running).toBe(false);
    expect(ports).toHaveLength(1); // a disposed hub spawns nothing
  });

  it('a worker that cannot be created logs ONE clear warning and keeps today\'s behaviour', () => {
    const warnings: string[] = [];
    const hub = new SimClockHub(() => { throw new Error('blocked by CSP'); }, 16, (m) => warnings.push(m));
    const c1 = createSimClock(() => {}, hub);
    const c2 = createSimClock(() => {}, hub);
    c1.start(); c2.start(); c1.start();
    expect(c1.running).toBe(false);
    expect(c2.running).toBe(false);
    expect(hub.failure).toBe('blocked by CSP');
    expect(warnings).toEqual([simClockUnavailableMessage('blocked by CSP')]);
    expect(warnings[0]).toContain('Background simulation clock unavailable');
    expect(warnings[0]).toContain('pauses while the tab is hidden');
  });

  it('an environment without workers is reported the same way', () => {
    const warnings: string[] = [];
    const hub = new SimClockHub(() => null, 16, (m) => warnings.push(m));
    createSimClock(() => {}, hub).start();
    expect(hub.failure).toBe('Web Workers are not available');
    expect(warnings).toHaveLength(1);
  });

  it('a worker load error (onerror) terminates it, warns once and stops delivering', () => {
    const { hub, ports, warnings } = fakeHub();
    let n = 0;
    const c = createSimClock(() => n++, hub);
    c.start();
    ports[0].onerror!({ message: 'Failed to fetch module script' });
    expect(ports[0].terminated).toBe(true);
    expect(hub.failure).toBe('Failed to fetch module script');
    expect(warnings).toHaveLength(1);
    ports[0].tick(); // handler was detached
    expect(n).toBe(0);
    c.stop(); c.start();
    expect(ports).toHaveLength(1); // no retry after a failure
  });

  it('a throwing listener does not starve the others', () => {
    const { hub, ports } = fakeHub();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let n = 0;
    createSimClock(() => { throw new Error('boom'); }, hub).start();
    createSimClock(() => n++, hub).start();
    ports[0].tick();
    expect(n).toBe(1);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('plan-2360: 16 ms stays the default; a source without an interval request never retunes', () => {
    const { hub, ports } = fakeHub();
    const loop = new SimulationLoop({ setAnimationLoop: () => {} });
    const clock = createSimClock(() => loop.tickFromClock(), hub);
    loop.setClockSource(clock);
    loop.start();
    expect(ports[0].sent).toEqual([{ type: 'start', intervalMs: 16, gen: 1 }]);
    expect(hub.workerIntervalMs).toBe(16);
    expect(clock.wakeCadence!().intervalMs).toBe(16);
    loop.stop();
    loop.setClockSource(null);
    clock.dispose();
  });

  it('the loop drives its clock source and releases it on stop', () => {
    const { hub, ports } = fakeHub();
    const loop = new SimulationLoop({ setAnimationLoop: () => {} });
    const clock = createSimClock(() => loop.tickFromClock(), hub);
    loop.setClockSource(clock);
    expect(ports).toHaveLength(0); // not running yet
    loop.start();
    expect(clock.running).toBe(true);
    loop.stop();
    expect(clock.running).toBe(false);
    expect(ports[0].terminated).toBe(true);
    loop.setClockSource(null);
    clock.dispose();
  });
});

describe('sim clock worker core', () => {
  function fakeTimers() {
    const active = new Map<number, () => void>();
    let next = 1;
    return {
      active,
      timers: {
        setInterval: (h: () => void, _ms: number) => { const id = next++; active.set(id, h); return id; },
        clearInterval: (id: unknown) => { active.delete(id as number); },
      },
      fire() { for (const h of active.values()) h(); },
    };
  }

  it('posts generation and discard-only timestamp, restarts cleanly and stops', () => {
    const posted: SimClockWorkerTick[] = [];
    const t = fakeTimers();
    const handle = createSimClockWorkerCore((tick) => posted.push([...tick]), t.timers, () => 1234);
    handle({ type: 'start', intervalMs: 16, gen: 4 });
    t.fire();
    expect(posted).toEqual([[4, 1234]]);
    handle({ type: 'start', intervalMs: 8, gen: 5 }); // restart replaces the interval
    expect(t.active.size).toBe(1);
    t.fire();
    expect(posted).toEqual([[4, 1234], [5, 1234]]);
    handle({ type: 'stop' }); handle({ type: 'stop' });
    expect(t.active.size).toBe(0);
    t.fire();
    expect(posted).toEqual([[4, 1234], [5, 1234]]);
  });

  it('clamps a bad interval', () => {
    const ms: number[] = [];
    const handle = createSimClockWorkerCore(() => {}, {
      setInterval: (_h, m) => { ms.push(m); return 1; },
      clearInterval: () => {},
    });
    handle({ type: 'start', intervalMs: Number.NaN, gen: 1 });
    handle({ type: 'start', intervalMs: 0, gen: 2 });
    expect(ms).toEqual([1, 1]);
  });
});

describe('real worker (browser)', () => {
  it('delivers ticks while no frame arrives and stops after dispose', async () => {
    const hub = new SimClockHub(createSimClockWorker);
    let ticks = 0;
    const progress = tickBarrier(6);
    const c = createSimClock(() => { ticks++; progress.tick(); }, hub);
    let quietWindow: ReturnType<typeof tickBarrier> | null = null;
    const observerHub = new SimClockHub(createSimClockWorker);
    const observer = createSimClock(() => quietWindow?.tick(), observerHub);
    try {
      c.start();
      expect(hub.failure).toBeNull();
      await progress.done;
      expect(ticks).toBeGreaterThan(5);
      c.dispose();
      expect(hub.workerAlive).toBe(false);
      const after = ticks;
      // Observe six real ticks from an independent worker after disposal.
      quietWindow = tickBarrier(6);
      observer.start();
      await quietWindow.done;
      expect(ticks).toBe(after);
    } finally {
      progress.dispose(); quietWindow?.dispose();
      c.dispose(); observer.dispose(); hub.dispose(); observerHub.dispose();
    }
  }, 35_000);

  it('the viewer installs the lazily loaded clock and releases it on dispose', async () => {
    const { createTestViewer } = await import('./helpers/create-test-viewer');
    const handle = await createTestViewer('webgl', { width: 200, height: 120 });
    const viewer = handle.viewer;
    try {
      // The clock host is an import() chunk (bundle-eager-imports guard); it arrives after boot.
      await vi.waitFor(() => expect(viewer.loop.clockSource).not.toBeNull(), { timeout: 5000 });
      expect(viewer.loop.clockStatus.backgroundEnabled).toBe(true);
    } finally {
      handle.dispose();
    }
    expect(viewer.loop.clockSource).toBeNull();
  });
});
