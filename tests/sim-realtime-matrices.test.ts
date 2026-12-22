// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2360 Phase 1 (gate finding 1) — with the REAL worker clock as the primary pace
 * maker at 250 Hz and a 4 ms wake, most blocks hold ONE step. The per-substep
 * world-matrix helpers only refresh from the second step of a block on
 * (`rv-world-matrix.ts`), so the walk after every clock block (`onClockAdvance`) is
 * mandatory: without it a sensor / collider mounted on a moving carrier (frozen local
 * matrix, as the freeze pass leaves it) keeps a stale pose between frames. Here no
 * frame is rendered at all and the sensor must still see the MU, and the collider box
 * must still follow the carrier.
 *
 * The page is visible (Playwright reports every page as visible); hidden-page
 * behaviour is pinned by `sim-loop-clock-primary.node.test.ts` with a stubbed
 * visibility.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Box3, BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';
import { SimClockHub, createSimClock, createSimClockWorker } from '../src/core/engine/rv-sim-clock';

const restore: (() => void)[] = [];
afterEach(() => { for (const r of restore.splice(0)) r(); });

function scene() {
  const root = new Scene();
  const carrier = new Object3D();          // a drive moving along +X at 1 m/s
  root.add(carrier);
  const sensor = new Object3D();           // mounted 0.2 m ahead on the carrier
  sensor.position.set(0.2, 0, 0);
  carrier.add(sensor);
  const collider = new Mesh(new BoxGeometry(0.05, 0.05, 0.05), new MeshBasicMaterial());
  carrier.add(collider);                   // collider box riding on the carrier
  const mu = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
  mu.position.set(0.5, 0, 0);              // waits 0.3 m ahead of the sensor
  root.add(mu);
  root.updateMatrixWorld();
  for (const o of [sensor, collider]) { o.updateMatrix(); o.matrixAutoUpdate = false; }
  const sensorWorld = new Vector3();
  const box = new Box3();
  let firstSeenAt = -1;
  let maxColliderLag = 0;
  return {
    root, carrier,
    step(simTime: number, dt: number) {
      // The sensor and the collider read the pose of the previous block's walk
      // (one step behind at most, never a whole frame).
      sensorWorld.setFromMatrixPosition(sensor.matrixWorld);
      if (firstSeenAt < 0 && Math.abs(sensorWorld.x - mu.position.x) < 0.05) firstSeenAt = simTime;
      box.setFromObject(collider);
      const lag = carrier.position.x - (box.min.x + box.max.x) / 2;
      if (lag > maxColliderLag) maxColliderLag = lag;
      carrier.position.x += dt;
    },
    get firstSeenAt() { return firstSeenAt; },
    get maxColliderLag() { return maxColliderLag; },
  };
}

const MIN_WALL_SINCE_FIRST_BLOCK = 0.6; // s of wall time the real-time claim is judged over
const POLL_MS = 20;
const POLL_LIMIT_MS = 20_000;

describe('primary clock at 250 Hz: world matrices per block, no frames', () => {
  it('one step per block, the sensor sees the MU and the collider follows the carrier', async () => {
    const s = scene();
    const hub = new SimClockHub(createSimClockWorker);
    const loop = new SimulationLoop({ setAnimationLoop: () => {} }); // no frame ever arrives
    // The loop's own wall-clock reads, so the first block's baseline is the exact `now`
    // tickFromClock integrated up to (not a later read after its steps ran).
    let lastWallRead = 0;
    loop.wallClock = () => (lastWallRead = performance.now() / 1000);
    let simTime = 0;
    let renders = 0;
    let walks = 0;
    let firstBlockWall = -1;
    let simAtFirstBlock = 0;
    const blocks: number[] = [];
    loop.onFixedUpdate = (dt) => { simTime += dt; s.step(simTime, dt); };
    loop.onRender = () => { renders++; };
    loop.onClockAdvance = (n) => {
      if (firstBlockWall < 0) { firstBlockWall = lastWallRead; simAtFirstBlock = simTime; }
      walks++; blocks.push(n); s.root.updateMatrixWorld();
    };
    const clock = createSimClock(() => loop.tickFromClock(), hub);
    loop.setClockSource(clock);
    restore.push(() => { loop.stop(); loop.setClockSource(null); clock.dispose(); hub.dispose(); });

    setClockPrimary(loop, true, { stepHz: 250, wakeMs: 4 });
    loop.start();
    // Poll for the ticks instead of waiting a fixed time: under CPU load the worker can
    // start late (0 or 13 blocks seen in a fixed 900 ms), which says nothing about the
    // pacing once it runs. Wait until enough blocks ran, the sensor fired and enough wall
    // time passed since the FIRST block for the real-time claim to mean something.
    const pollStart = performance.now();
    let wall = 0;
    let simSinceFirst = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (firstBlockWall >= 0) {
        wall = performance.now() / 1000 - firstBlockWall;
        simSinceFirst = simTime - simAtFirstBlock;
      }
      if (walks > 50 && s.firstSeenAt >= 0 && wall >= MIN_WALL_SINCE_FIRST_BLOCK) break;
      if (performance.now() - pollStart > POLL_LIMIT_MS) {
        throw new Error(`not reached within ${POLL_LIMIT_MS} ms (walks > 50, sensor fired, `
          + `${MIN_WALL_SINCE_FIRST_BLOCK} s since first block): walks=${walks}, `
          + `simTime=${simTime.toFixed(3)} s, firstSeenAt=${s.firstSeenAt}, wallSinceFirstBlock=`
          + `${wall.toFixed(3)} s, hub.failure=${String(hub.failure)}`);
      }
    }

    expect(hub.failure).toBeNull();
    expect(loop.clockPrimary).toBe(true);
    expect(loop.fixedTimeStepHz).toBe(250);
    expect(renders).toBe(0);
    expect(walks).toBeGreaterThan(50);
    // Real time from the first wake-up on (no stall threshold), measured from the first
    // clock block: the worker's start-up delay is not part of the claim. The first block
    // itself integrated start->first wake (clamped), so it is excluded on both sides. Upper
    // bound: after that block every wall second since its `now` is integrated at most once,
    // plus the accumulator remainder it left (< one 4 ms step, tickFromClock /
    // advanceAccumulator) — hence the same `+ 0.004`. Generous for CI below.
    expect(simSinceFirst).toBeGreaterThan(wall * 0.6);
    expect(simSinceFirst).toBeLessThanOrEqual(wall + 0.004 + 1e-6);
    // The sensor rode 0.3 m to the MU at 1 m/s: detected after ~0.3 s of sim time.
    expect(s.firstSeenAt).toBeGreaterThan(0.2);
    expect(s.firstSeenAt).toBeLessThan(0.4);
    // The collider pose lags the carrier by at most the steps of one block.
    const maxBlock = Math.max(...blocks);
    expect(s.maxColliderLag).toBeLessThanOrEqual(maxBlock / 250 + 1e-6);
  }, POLL_LIMIT_MS + 10_000);
});
