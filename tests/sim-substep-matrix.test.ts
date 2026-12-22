// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3b, §9 `sim-substep-matrix` (finding 7, audit C2) — world matrices
 * stay valid on EVERY fixed step of a block, without a render in between.
 *
 * One rendered frame at 1000 Hz runs ~16 fixed steps, but the scene walk
 * (`scene.updateMatrixWorld()`) runs once per frame. A node below a mover that the
 * freeze pass made frozen-local (`matrixAutoUpdate = false`) answers three's
 * `updateWorldMatrix(true, false)` with the pose of the block START — for the whole
 * block. The consumers that read such a node inside the tick go through
 * `updateWorldMatrixForStep` / `refreshWorldMatrixForStep` (`rv-world-matrix.ts`).
 *
 * plan-2676 F8 switched the semantics to be independent of the frame grouping: the
 * viewer loop walks the scene before steps 1..N (`SimulationLoop.onStepBoundary`), so
 *
 *  - step 0 of a block: unchanged (the block-start matrices; the default 60 Hz with
 *    one step per frame behaves exactly as before, the hook is never called);
 *  - steps 1..N: the pose of the PREVIOUS fixed step, exactly like a step 0 - N steps
 *    in one frame read what N frames with one step read (`sim-substep-grouping.test.ts`);
 *  - a block nobody walks (bare loop without the hook): the chain refresh of plan-2330
 *    3b stays as the fallback (current pose of the parent chain).
 *
 * Driven through the REAL loop (`SimulationLoop`, renderer path, 1000 Hz), consumers:
 * a sensor box (`RVSensor`), a stopper collider (`RVTransportStopper`), a zone
 * (`RVZone`), each mounted 0.2 m ahead on a carrier moving +X at 1 m/s. The grip
 * (`RVGrip.alignOnPick` refreshes its align chain itself, plan-2016) runs through the
 * same loop blocks in `sim-step-hz.test.ts` part 2.
 */

import { describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { SimulationLoop, currentBlockSubstep, currentStepWalked } from '../src/core/engine/rv-simulation-loop';
import { refreshWorldMatrixForStep, updateWorldMatrixForStep } from '../src/core/engine/rv-world-matrix';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { RVZone } from '../src/core/engine/rv-zone';

const OFFSET = 0.2; // m, mount offset ahead of the carrier
const SPEED = 1;    // m/s

/** Carrier (a drive node: matrixAutoUpdate) with a frozen-local mount below it. */
function rig() {
  const scene = new Scene();
  const carrier = new Object3D();
  carrier.name = 'Carrier';
  scene.add(carrier);
  const mount = (name: string) => {
    const n = new Object3D();
    n.name = name;
    n.position.set(OFFSET, 0, 0);
    carrier.add(n);
    return n;
  };
  const sensorNode = mount('Sensor');
  const stopperNode = mount('Stopper');
  const zoneNode = mount('Zone');
  const plainNode = mount('Plain');
  for (const n of [sensorNode, stopperNode, zoneNode, plainNode]) {
    n.updateMatrix();
    n.matrixAutoUpdate = false; // freeze pass: dynamic, not a local mover
  }
  scene.updateMatrixWorld(true); // the block-start walk (clears every matrixWorldNeedsUpdate)
  const center = { x: 0, y: 0, z: 0 };
  const size = { x: 0.1, y: 0.1, z: 0.1 };
  const sensor = new RVSensor(sensorNode, AABB.fromBoxCollider(sensorNode, center, size));
  sensor.boxColliderData = { center, size };
  const stopper = new RVTransportStopper(stopperNode);
  const zone = new RVZone(zoneNode);
  return { scene, carrier, sensor, stopper, zone, plainNode };
}

/** Renderer-driven loop at `hz`; frames handed in by the test (no render work). */
function frameLoop(hz: number) {
  let cb: ((t: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: (fn) => { cb = fn; } });
  let wall = 0;
  loop.wallClock = () => wall;
  loop.setFixedTimeStepHz(hz);
  loop.start();
  const frame = (ms: number) => { wall = ms / 1000; cb!(ms); };
  frame(0);
  return { loop, frame };
}

interface Sample { substep: number; carrierX: number; sensor: number; stopper: number; zone: number; plain: number }

/** `walk`: wire the step-boundary walk exactly like `rv-viewer-boot.ts` (plan-2676 F8). */
function runBlock(hz: number, frameMs: number, walk = true) {
  const r = rig();
  const { loop, frame } = frameLoop(hz);
  let walks = 0;
  if (walk) loop.onStepBoundary = () => { walks++; r.scene.updateMatrixWorld(); };
  const samples: Sample[] = [];
  const v = new Vector3();
  loop.onFixedUpdate = (dt) => {
    r.carrier.position.x += SPEED * dt; // the drive moves first in the tick
    r.sensor.updateAABBIfMoved();
    r.stopper.updateBounds();
    r.zone.updateBounds();
    r.plainNode.updateWorldMatrix(true, false); // control: the historical call
    samples.push({
      substep: currentBlockSubstep(),
      carrierX: r.carrier.position.x,
      sensor: r.sensor.aabb.center.x,
      stopper: r.stopper.bounds.getCenter(v).x,
      zone: r.zone.bounds.getCenter(v).x,
      plain: v.setFromMatrixPosition(r.plainNode.matrixWorld).x,
    });
  };
  loop.onRender = () => {}; // NO scene walk inside the block
  frame(frameMs);
  loop.stop();
  return { samples, r, walks };
}

describe('world matrices on every fixed step of a block (plan-2330 3b, plan-2676 F8)', () => {
  it('1000 Hz, one 16 ms frame, walked: every step reads the pose of the previous fixed step', () => {
    const { samples, walks } = runBlock(1000, 16);
    expect(samples.length).toBeGreaterThanOrEqual(15);
    expect(samples.map((s) => s.substep)).toEqual(samples.map((_, i) => i));
    expect(walks).toBe(samples.length - 1); // before steps 1..N, never before step 0
    for (const s of samples) {
      // Every step is a step 0: the frozen mount holds the carrier pose of the previous step.
      const previousStepX = s.carrierX - SPEED / 1000;
      expect(s.stopper, `stopper @${s.substep}`).toBeCloseTo(previousStepX + OFFSET, 9);
      expect(s.zone, `zone @${s.substep}`).toBeCloseTo(previousStepX + OFFSET, 9);
      expect(s.plain, `plain @${s.substep}`).toBeCloseTo(previousStepX + OFFSET, 9);
      // The sensor refreshes unconditionally since plan-2016 — current on every step.
      expect(s.sensor, `sensor @${s.substep}`).toBeCloseTo(s.carrierX + OFFSET, 9);
    }
  });

  it('1000 Hz, one 16 ms frame, NOT walked (fallback): sensor, stopper and zone follow the carrier on steps 1..N', () => {
    const { samples, walks } = runBlock(1000, 16, false);
    expect(walks).toBe(0);
    expect(samples.length).toBeGreaterThanOrEqual(15);
    expect(samples.map((s) => s.substep)).toEqual(samples.map((_, i) => i));
    const blockStartX = samples[0].carrierX - SPEED / 1000;
    for (const s of samples) {
      // Step 0: the block-start pose (what the last scene walk left) — unchanged semantics.
      const expected = (s.substep === 0 ? blockStartX : s.carrierX) + OFFSET;
      expect(s.stopper, `stopper @${s.substep}`).toBeCloseTo(expected, 9);
      expect(s.zone, `zone @${s.substep}`).toBeCloseTo(expected, 9);
      // The sensor refreshes unconditionally since plan-2016 — current on every step.
      expect(s.sensor, `sensor @${s.substep}`).toBeCloseTo(s.carrierX + OFFSET, 9);
    }
    // Control: three's updateWorldMatrix(true,false) keeps the block-start pose all block long.
    const last = samples[samples.length - 1];
    expect(last.plain).toBeCloseTo(blockStartX + OFFSET, 9);
    expect(last.carrierX - blockStartX).toBeGreaterThan(0.014);
  });

  it('60 Hz, one step per frame: every consumer reads exactly what it read before (step 0)', () => {
    const { samples, walks } = runBlock(60, 1000 / 60);
    expect(samples).toHaveLength(1);
    expect(walks).toBe(0); // ×1, one step per frame: the F8 walk never runs
    const s = samples[0];
    expect(s.substep).toBe(0);
    expect(s.stopper).toBeCloseTo(s.plain, 12);
    expect(s.zone).toBeCloseTo(s.plain, 12);
  });

  it('outside a block (capture, tests, direct calls) the index is 0 and the helpers are the historical calls', () => {
    expect(currentBlockSubstep()).toBe(0);
    const r = rig();
    r.carrier.position.x = 1;
    updateWorldMatrixForStep(r.plainNode);
    expect(new Vector3().setFromMatrixPosition(r.plainNode.matrixWorld).x).toBeCloseTo(OFFSET, 12); // stale like before
    refreshWorldMatrixForStep(r.plainNode);
    expect(new Vector3().setFromMatrixPosition(r.plainNode.matrixWorld).x).toBeCloseTo(OFFSET, 12);
  });

  it('the block index returns to 0 after a block, also when a step throws', () => {
    const { loop, frame } = frameLoop(1000);
    let n = 0;
    loop.onStepBoundary = () => {};
    loop.onFixedUpdate = () => {
      if (n > 0) expect(currentStepWalked()).toBe(true);
      if (++n === 3) throw new Error('boom');
    };
    expect(() => frame(16)).toThrow('boom');
    expect(currentBlockSubstep()).toBe(0);
    expect(currentStepWalked()).toBe(false);
    loop.stop();
  });
});
