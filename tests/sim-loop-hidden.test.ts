// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 F1/F4 (browser) — hidden page, rAF paused: the REAL worker clock
 * keeps the simulation time running, and the world matrices are refreshed
 * after each clock block, so a sensor mounted below a moving carrier (frozen
 * local matrix, like the freeze pass leaves it: `matrixAutoUpdate = false`)
 * sees a moving MU without a single render.
 *
 * The "sensor" here is the essential geometry of a ray/box sensor: it reads its
 * own world position from `matrixWorld` (exactly what goes stale without a
 * render, audit V1) and reports occupied when the MU is within its range.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Mesh, Object3D, Scene, Vector3, BoxGeometry, MeshBasicMaterial } from 'three';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { SimClockHub, createSimClock, createSimClockWorker } from '../src/core/engine/rv-sim-clock';
import { tickBarrier } from './helpers/tick-barrier';

const restore: (() => void)[] = [];
const hub = new SimClockHub(createSimClockWorker);

// Wait for the real worker to load before measuring the 900 ms simulation window.
beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    if (!hub.subscribe(() => resolve())) reject(new Error(hub.failure ?? 'Clock worker unavailable'));
  });
}, 30_000);

afterAll(() => hub.dispose());
afterEach(() => { for (const r of restore.splice(0)) r(); });

function hideDocument(): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  restore.push(() => {
    delete (document as unknown as Record<string, unknown>).hidden;
    delete (document as unknown as Record<string, unknown>).visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function scene() {
  const root = new Scene();
  const carrier = new Object3D();          // a drive moving along +X at 1 m/s
  root.add(carrier);
  const sensor = new Object3D();           // mounted 0.2 m ahead on the carrier
  sensor.position.set(0.2, 0, 0);
  carrier.add(sensor);
  const mu = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
  mu.position.set(0.5, 0, 0);              // waits 0.3 m ahead of the sensor
  root.add(mu);
  root.updateMatrixWorld();
  sensor.updateMatrix();
  sensor.matrixAutoUpdate = false;         // freeze pass: dynamic, not a local mover
  const sensorWorld = new Vector3();
  let firstSeenAt = -1;
  return {
    root, carrier, sensor, mu,
    step(simTime: number, dt: number) {
      carrier.position.x += dt;
      sensorWorld.setFromMatrixPosition(sensor.matrixWorld);
      if (firstSeenAt < 0 && Math.abs(sensorWorld.x - mu.position.x) < 0.05) firstSeenAt = simTime;
    },
    get firstSeenAt() { return firstSeenAt; },
  };
}

describe('hidden page: the worker clock simulates without rendering', () => {
  it('advances sim time, refreshes world matrices and lets the sensor see the MU', async () => {
    hideDocument();
    expect(document.hidden).toBe(true);
    const s = scene();
    // rAF paused: the renderer's animation loop is installed but never called.
    const loop = new SimulationLoop({ setAnimationLoop: () => {} });
    let simTime = 0;
    let renders = 0;
    let walks = 0;
    const progress = tickBarrier(60);
    loop.onFixedUpdate = (dt) => { simTime += dt; s.step(simTime, dt); };
    loop.onRender = () => { renders++; };
    loop.onClockAdvance = () => { walks++; s.root.updateMatrixWorld(); progress.tick(); };
    const clock = createSimClock(() => loop.tickFromClock(), hub);
    loop.setClockSource(clock);
    restore.push(() => { progress.dispose(); loop.stop(); loop.setClockSource(null); clock.dispose(); hub.dispose(); });

    const t0 = performance.now();
    loop.start();
    await progress.done;
    const wall = (performance.now() - t0) / 1000;

    expect(hub.failure).toBeNull();
    expect(renders).toBe(0);
    expect(loop.clockDriving).toBe(true);
    expect(walks).toBeGreaterThan(10);
    // Hand-over after 100 ms; then (close to) real time. Generous for CI.
    expect(simTime).toBeGreaterThan((wall - 0.1) * 0.6);
    expect(simTime).toBeLessThanOrEqual(wall + 1e-6);
    // The sensor rode 0.3 m to the MU at 1 m/s: detected after ~0.3 s of sim time.
    expect(s.firstSeenAt).toBeGreaterThan(0.2);
    expect(s.firstSeenAt).toBeLessThan(0.45);
  }, 20_000);

  it('control: without the matrix refresh the frozen sensor never moves', () => {
    const s = scene();
    let simTime = 0;
    for (let i = 0; i < 60; i++) { simTime += 1 / 60; s.step(simTime, 1 / 60); }
    expect(s.firstSeenAt).toBe(-1);
  });
});
