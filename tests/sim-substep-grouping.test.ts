// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 F8, §9.10 `sim-substep-grouping` — world matrices, stopper and zone events
 * per simulation step do NOT depend on how the fixed steps are grouped into frames.
 *
 * Gate round 2 finding 1: with several steps in one frame, steps 1..N refreshed the
 * parent chain (current pose) while step 0 read the pose the last scene walk left (the
 * previous step's). The same motion then gave 0.250 m with one step per frame and
 * 0.266667 m with four — the speed factor (more steps per frame) would have changed
 * sensor, stopper and zone results. Since F8 the loop walks the scene before steps 1..N
 * (`SimulationLoop.onStepBoundary`, wired like `rv-viewer-boot.ts`), and every step
 * reads the pose of the previous fixed step.
 *
 * Same rig and motion through the REAL loop (renderer path, 60 Hz): run A one step per
 * frame (render walk between frames, like production), run B four steps per frame.
 * Per sim step: carrier pose, stopper box + its sweep predecessor (`prevBounds`,
 * `hasPrev` — what the push reads), zone box, a raw `matrixWorld` reader
 * (`refreshWorldMatrixForStep`, the Private moving-collider registry's call) and the
 * enter/leave events of a fixed probe point. Bit-identical (`toEqual`), not "close".
 */

import { describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { SimulationLoop, currentBlockSubstep } from '../src/core/engine/rv-simulation-loop';
import { refreshWorldMatrixForStep } from '../src/core/engine/rv-world-matrix';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { RVZone } from '../src/core/engine/rv-zone';

const OFFSET = 0.2; // m, mount offset ahead of the carrier
const SPEED = 1;    // m/s
const PROBE = new Vector3(0.5, 0, 0); // a waiting MU's point: stopper/zone pass over it
const HZ = 60;

function rig() {
  const scene = new Scene();
  const carrier = new Object3D(); // a drive node: matrixAutoUpdate
  scene.add(carrier);
  const bracket = new Object3D(); // frozen-local intermediate (two frozen levels)
  bracket.position.set(OFFSET / 2, 0, 0);
  carrier.add(bracket);
  const mount = () => {
    const n = new Object3D();
    n.position.set(OFFSET / 2, 0, 0);
    bracket.add(n);
    return n;
  };
  const stopperNode = mount();
  const zoneNode = mount();
  const rawNode = mount();
  for (const n of [bracket, stopperNode, zoneNode, rawNode]) {
    n.updateMatrix();
    n.matrixAutoUpdate = false; // freeze pass: dynamic, not a local mover
  }
  scene.updateMatrixWorld(true);
  return { scene, carrier, rawNode, stopper: new RVTransportStopper(stopperNode), zone: new RVZone(zoneNode) };
}

interface StepRecord {
  carrierX: number;
  stopper: number[]; prev: number[]; hasPrev: boolean;
  zone: number[]; raw: number;
  stopperHit: boolean; zoneHit: boolean;
}

/** Runs `steps` fixed steps with `perFrame` steps per frame; `walk` wires the F8 hook. */
function run(perFrame: number, steps: number, walk = true) {
  const r = rig();
  let cb: ((t: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: (fn) => { cb = fn; } });
  let wall = 0;
  loop.wallClock = () => wall;
  loop.setFixedTimeStepHz(HZ);
  if (walk) loop.onStepBoundary = () => r.scene.updateMatrixWorld();
  loop.onRender = () => r.scene.updateMatrixWorld(); // the render walk between frames
  const records: StepRecord[] = [];
  const events: string[] = [];
  let maxSubstep = 0;
  const v = new Vector3();
  let stopperWas = false;
  let zoneWas = false;
  loop.onFixedUpdate = (dt) => {
    if (records.length >= steps) return;
    maxSubstep = Math.max(maxSubstep, currentBlockSubstep());
    r.carrier.position.x += SPEED * dt; // the drive moves first in the tick
    r.stopper.updateBounds();
    r.zone.updateBounds();
    refreshWorldMatrixForStep(r.rawNode);
    const stopperHit = r.stopper.bounds.containsPoint(PROBE);
    const zoneHit = r.zone.bounds.containsPoint(PROBE);
    const i = records.length;
    if (stopperHit !== stopperWas) events.push(`${i}:stopper:${stopperHit ? 'enter' : 'leave'}`);
    if (zoneHit !== zoneWas) events.push(`${i}:zone:${zoneHit ? 'enter' : 'leave'}`);
    stopperWas = stopperHit;
    zoneWas = zoneHit;
    const b = r.stopper.bounds;
    const p = r.stopper.prevBounds;
    const z = r.zone.bounds;
    records.push({
      carrierX: r.carrier.position.x,
      stopper: [b.min.x, b.max.x, b.min.y, b.max.y],
      prev: [p.min.x, p.max.x],
      hasPrev: r.stopper.hasPrev,
      zone: [z.min.x, z.max.x],
      raw: v.setFromMatrixPosition(r.rawNode.matrixWorld).x,
      stopperHit, zoneHit,
    });
  };
  loop.start();
  // A nanosecond over the exact frame, so float rounding never splits a frame into
  // 0 + 2 steps (drift after 48 frames: 5e-8 s, far below one step).
  const frameMs = (perFrame * 1000) / HZ + 1e-6;
  let t = 0;
  cb!(t);
  for (let guard = 0; records.length < steps && guard < steps * 4; guard++) {
    t += frameMs;
    wall = t / 1000;
    cb!(t);
  }
  loop.stop();
  return { records, events, maxSubstep };
}

describe('step results independent of the frame grouping (plan-2676 F8, §9.10)', () => {
  const STEPS = 48; // 0.8 s: stopper and zone pass the probe completely

  it('one vs four steps per frame: identical matrices, boxes and events on every sim step', () => {
    const a = run(1, STEPS);
    const b = run(4, STEPS);
    expect(a.records).toHaveLength(STEPS);
    expect(b.records).toHaveLength(STEPS);
    expect(a.maxSubstep).toBe(0);              // run A really is one step per frame
    expect(b.maxSubstep).toBeGreaterThanOrEqual(3); // run B really groups four
    expect(b.records).toEqual(a.records);
    expect(b.events).toEqual(a.events);
    // The probe is crossed: enter and leave of both boxes happened.
    expect(a.events.filter((e) => e.includes('enter'))).toHaveLength(2);
    expect(a.events.filter((e) => e.includes('leave'))).toHaveLength(2);
  });

  it('every step reads the pose of the PREVIOUS fixed step (the frozen mount lags one step)', () => {
    const { records } = run(4, STEPS);
    for (let i = 0; i < records.length; i++) {
      const previousX = records[i].carrierX - SPEED / HZ;
      expect(records[i].raw, `raw @${i}`).toBeCloseTo(previousX + OFFSET, 12);
      expect((records[i].stopper[0] + records[i].stopper[1]) / 2, `stopper @${i}`).toBeCloseTo(previousX + OFFSET, 12);
    }
    // After four steps the box centre is at 3/60 m travel + offset — no longer 4/60 (0.266667 m).
    expect((records[3].zone[0] + records[3].zone[1]) / 2).toBeCloseTo(OFFSET + 3 / 60, 12);
  });

  it('control: without the step-boundary walk the grouping changes the results (the gate finding)', () => {
    const a = run(1, STEPS, false);
    const b = run(4, STEPS, false);
    expect(a.records).toHaveLength(STEPS);
    expect(b.records).not.toEqual(a.records);
  });
});
