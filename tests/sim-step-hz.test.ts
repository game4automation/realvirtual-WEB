// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a, §9 `sim-step-hz` part 1 — the loop runs at the model's step.
 * plan-2330, §9 `sim-step-hz` part 1 — the loop runs at any fixed step (engine API; the
 * viewer itself stays at the default 60 Hz, there is no user-facing step setting).
 *
 *  - `setFixedTimeStepHz` sets the step and derives the sub-step ceiling from the
 *    substep window: 6 at 60 Hz (pinned with `perf/simulation-loop-lost-time`),
 *    25 / 100 at 250 / 1000 Hz (finding 9);
 *  - a drive covers the same distance in the same simulated time at 60, 250 and
 *    1000 Hz (jog and an accelerated positioning move) — mm units unchanged
 *    (component-model 7);
 *  - `sim.clockStatus` reports the real target Hz;
 *  - the viewer applies the MAIN model's step at load / reset, never a placement's.
 *  - `sim.clockStatus` reports the real target Hz.
 *
 * Part 2 (Phase 3b, below): a sensor and a DirectlyGrip on a belt trip / pick after the same
 * simulated time at 60, 250 and 1000 Hz (within one 60 Hz step).
 */

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { CR, node as migrateNode, sceneToGlb } from './helpers/migrate-769-fixtures';
import type { RVGrip } from '../src/core/engine/rv-grip';
import {
  DEFAULT_FIXED_STEP_HZ, SimulationLoop, SUBSTEP_WINDOW_SECONDS, maxSubStepsForStep,
} from '../src/core/engine/rv-simulation-loop';
import { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { readModelSimStepHz } from '../src/core/engine/rv-sim-step';
import { RVViewer } from '../src/core/rv-viewer';
import { getProblems } from '../src/core/hmi/problems-store';
import { clearSimStepProblems } from '../src/core/engine/rv-sim-step';

const RATES = [60, 100, 250, 500, 1000] as const;

/** A renderer-driven loop whose frames we hand in (ms timestamps, like rAF). */
function frameLoop() {
  let cb: ((t: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: (fn) => { cb = fn; } });
  let wall = 0;
  loop.wallClock = () => wall;
  loop.start();
  const frame = (ms: number) => { wall = ms / 1000; cb!(ms); };
  frame(0); // baseline frame
  return { loop, frame };
}

/** Run `seconds` of 60 fps frames; returns the number of fixed updates. */
function runFrames(f: ReturnType<typeof frameLoop>, seconds: number, startMs = 0): number {
  let steps = 0;
  const prev = f.loop.onFixedUpdate;
  f.loop.onFixedUpdate = (dt) => { steps++; prev(dt); };
  const frames = Math.round(seconds * 60);
  for (let i = 1; i <= frames; i++) f.frame(startMs + (i * 1000) / 60);
  f.loop.onFixedUpdate = prev;
  return steps;
}

function makeDrive(opts: { jog?: boolean; acceleration?: number } = {}): RVDrive {
  const node = new Object3D();
  node.name = 'Axis';
  new Group().add(node);
  const drive = new RVDrive(node);
  drive.Direction = DriveDirection.LinearX;
  drive.TargetSpeed = 500;
  if (opts.jog) drive.JogForward = true;
  if (opts.acceleration !== undefined) { drive.UseAcceleration = true; drive.Acceleration = opts.acceleration; }
  drive.initDrive();
  return drive;
}

describe('SimulationLoop step rate (plan-2330 Phase 3a)', () => {
  it('derives the sub-step ceiling from the substep window — 6 at 60 Hz', () => {
    expect(SUBSTEP_WINDOW_SECONDS).toBe(0.1);
    expect(RATES.map((hz) => maxSubStepsForStep(1 / hz))).toEqual([6, 10, 25, 50, 100]);
    const loop = new SimulationLoop();
    expect(loop.fixedTimeStepHz).toBe(DEFAULT_FIXED_STEP_HZ);
    expect(loop.maxSubSteps).toBe(6);
    for (const hz of RATES) {
      expect(loop.setFixedTimeStepHz(hz)).toBe(true);
      expect(loop.fixedTimeStep).toBe(1 / hz);
      expect(loop.fixedTimeStepHz).toBe(hz);
      expect(loop.maxSubSteps).toBe(Math.round(0.1 * hz));
    }
  });

  it('refuses a non-finite or non-positive rate and keeps the step', () => {
    const loop = new SimulationLoop();
    loop.setFixedTimeStepHz(250);
    for (const bad of [0, -60, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(loop.setFixedTimeStepHz(bad)).toBe(false);
      expect(loop.fixedTimeStepHz).toBe(250);
    }
  });

  it('integrates real time at every rate: 1 s of frames = hz steps (±1)', () => {
    for (const hz of RATES) {
      const f = frameLoop();
      f.loop.setFixedTimeStepHz(hz);
      const steps = runFrames(f, 1);
      expect(Math.abs(steps - hz), `${hz} Hz`).toBeLessThanOrEqual(1);
      expect(f.loop.lostSimSeconds).toBe(0);
      f.loop.stop();
    }
  });

  it('a jogging drive covers the same distance in the same simulated time at 60/250/1000 Hz', () => {
    const travelled: number[] = [];
    for (const hz of [60, 250, 1000]) {
      const drive = makeDrive({ jog: true });
      let simTime = 0;
      let movingFrom: number | null = null;
      const f = frameLoop();
      f.loop.setFixedTimeStepHz(hz);
      f.loop.onFixedUpdate = (dt) => {
        simTime += dt;
        drive.update(dt);
        // Unity parity (`updateJog`): the step that picks the jog up integrates the
        // previous (zero) speed — a one-step start latency, not a lost loop step. The
        // travel is measured from the end of that step.
        movingFrom ??= simTime;
      };
      runFrames(f, 2);
      f.loop.stop();
      expect(movingFrom).toBe(1 / hz);
      // Normalise to exactly the simulated moving time (frame vs step phase differs by < 1 step).
      travelled.push(drive.currentPosition / (simTime - movingFrom!));
    }
    for (const v of travelled) expect(v).toBeCloseTo(500, 6);
  });

  it('an accelerated positioning move arrives at the same simulated time (within one step)', () => {
    const arrival: number[] = [];
    for (const hz of [60, 250, 1000]) {
      const drive = makeDrive({ acceleration: 1000 });
      drive.startMove(300);
      const dt = 1 / hz;
      let t = 0;
      while (Math.abs(drive.currentPosition - 300) > 1e-6 && t < 5) { drive.update(dt); t += dt; }
      expect(drive.currentPosition).toBeCloseTo(300, 6);
      arrival.push(t);
    }
    // The profile is the same; only its sampling differs: 60 Hz quantises the arrival
    // to 16.7 ms (one step of the ramp-down may land late), the finer rates agree closely.
    expect(Math.abs(arrival[0] - arrival[2])).toBeLessThanOrEqual(2 / 60 + 1e-9);
    expect(Math.abs(arrival[1] - arrival[2])).toBeLessThanOrEqual(2 / 250 + 1e-9);
  });

  it('sim.clockStatus reports the real target rate and the derived ceiling', () => {
    const loop = new SimulationLoop();
    expect(loop.clockStatus).toMatchObject({ targetHz: 60, maxSubSteps: 6 });
    loop.setFixedTimeStepHz(250);
    expect(loop.clockStatus).toMatchObject({ targetHz: 250, maxSubSteps: 25 });
    loop.setFixedTimeStepHz(1000);
    expect(loop.clockStatus).toMatchObject({ targetHz: 1000, maxSubSteps: 100 });
  });

  it('a step change restarts the accumulator (no remainder of the old step)', () => {
    const f = frameLoop();
    let steps = 0;
    f.loop.onFixedUpdate = () => { steps++; };
    f.frame(10); // 10 ms accumulated at 60 Hz: no step yet
    expect(steps).toBe(0);
    f.loop.setFixedTimeStepHz(1000);
    f.frame(10.5); // 0.5 ms more: without the reset this would run 10 steps of 1 ms
    expect(steps).toBe(0);
    f.loop.stop();
  });
});

describe('the main model decides the step (viewer load / reset)', () => {
  function fakeViewer(root: Object3D | null) {
    return { loop: new SimulationLoop(), currentModel: root } as unknown as RVViewer & { loop: SimulationLoop };
  }
  const apply = (v: RVViewer) => (RVViewer.prototype as unknown as { _applyModelSimStep(this: RVViewer): void })
    ._applyModelSimStep.call(v);

  it('applies SceneSettings.fixedTimeStepHz of the main root; absent → 60 Hz', () => {
    clearSimStepProblems();
    const root = new Group();
    root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 250 } };
    const v = fakeViewer(root);
    apply(v);
    expect(v.loop.fixedTimeStepHz).toBe(250);
    expect(v.loop.maxSubSteps).toBe(25);
    root.userData.realvirtual = {};
    apply(v);
    expect(v.loop.fixedTimeStepHz).toBe(60);
    expect(v.loop.maxSubSteps).toBe(6);
  });

  it('runs an out-of-bounds stored step at 60 Hz and reports it', () => {
    clearSimStepProblems();
    const root = new Group();
    root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 5000 } };
    expect(readModelSimStepHz(root)).toMatchObject({ hz: 60, invalid: true, stored: 5000 });
    const v = fakeViewer(root);
    apply(v);
    expect(v.loop.fixedTimeStepHz).toBe(60);
    expect(getProblems().some((p) => p.code === 'sim-step-invalid')).toBe(true);
    root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 120 } }; // in bounds, not an option: used
    apply(v);
    expect(v.loop.fixedTimeStepHz).toBe(120);
    expect(getProblems().some((p) => p.code === 'sim-step-invalid')).toBe(false);
    clearSimStepProblems();
  });

  it('ignores a placed model\'s own step', () => {
    clearSimStepProblems();
    const root = new Group();
    const placement = new Group();
    placement.name = 'Press_0';
    placement.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 1000 } };
    root.add(placement);
    const v = fakeViewer(root);
    apply(v);
    expect(v.loop.fixedTimeStepHz).toBe(60);
    clearSimStepProblems();
  });
});

// ─── Part 2 (plan-2330 Phase 3b): sensor timing and grip at 60 / 250 / 1000 Hz ───

/**
 *   Cell
 *    ├─ Belt   Drive LinearZ jog 500 mm/s + TransportSurface, top y = 0.2, z 0.4 … 3.6
 *    ├─ Src    Source → Part (box 0.1) at (0, 0.25, 0.6)
 *    ├─ Sens   Sensor box 0.1 at (0, 0.25, 1.6)   — 1.0 m downstream: 2 s at 0.5 m/s
 *    └─ Grip   Grip DirectlyGrip, PartToGrip Sens at (0, 0.35, 1.6)
 */
async function beltCell(withGrip: boolean) {
  const scene = new Scene();
  scene.name = 'Cell';
  const box = (name: string, sx: number, sy: number, sz: number, extras?: Record<string, unknown>) => {
    const m = new Mesh(new BoxGeometry(sx, sy, sz), new MeshBasicMaterial());
    m.name = name;
    if (extras) m.userData.realvirtual = extras;
    return m;
  };
  const belt = box('Belt', 0.6, 0.1, 3.2, {
    Drive: { Direction: 'LinearZ', TargetSpeed: 500, JogForward: true },
    TransportSurface: { TransportDirection: { x: 0, y: 0, z: 1 } },
  });
  belt.position.set(0, 0.15, 2);
  const part = box('Part', 0.1, 0.1, 0.1, { MU: {} });
  part.position.set(-3, 0, 0);
  const src = migrateNode('Src', { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false, GenerateMU: true } });
  src.position.set(0, 0.25, 0.6);
  const sens = box('Sens', 0.1, 0.1, 0.1, { Sensor: {} });
  sens.position.set(0, 0.25, 1.6);
  scene.add(belt, part, src, sens);
  if (withGrip) {
    const grip = migrateNode('Grip', {
      Grip: { DirectlyGrip: true, OneBitControl: false, PlaceMode: 'Static', PartToGrip: CR('Sens', 'realvirtual.Sensor') },
    });
    grip.position.set(0, 0.35, 1.6);
    scene.add(grip);
  }
  const result = await loadBakedGLB('sim-step-belt.glb', new Scene(), { data: (await sceneToGlb(scene)).slice(0), loadKinematicsSidecar: false });
  const tm = result.transportManager;
  tm.preferCloneMU = true;
  const beltDrive = result.drives.find((d) => d.name === 'Belt') as RVDrive;
  const sensor = tm.sensors.find((s) => s.node.name === 'Sens')!;
  return { tm, beltDrive, sensor, grip: tm.grips[0] as RVGrip | undefined };
}

describe('part 2: sensor and grip follow simulated time at every step (plan-2330 Phase 3b)', () => {
  for (const hz of [60, 250, 1000]) {
    it(`${hz} Hz: the sensor trips after the same simulated time as at 60 Hz (within one 60 Hz step)`, async () => {
      const { tm, beltDrive, sensor } = await beltCell(false);
      let t = 0;
      let trippedAt = -1;
      // Through the real loop: 60 fps frames, hz/60 fixed steps per block, no render.
      const f = frameLoop();
      f.loop.setFixedTimeStepHz(hz);
      f.loop.onFixedUpdate = (dt) => {
        beltDrive.update(dt); tm.update(dt); t += dt;
        if (trippedAt < 0 && sensor.occupied) trippedAt = t;
      };
      runFrames(f, 4);
      f.loop.stop();
      // Front of the 0.1 m box reaches the 0.1 m sensor after (1.0 − 0.1) m / 0.5 m/s = 1.8 s.
      expect(trippedAt).toBeGreaterThan(1.8 - 1 / 60 - 1e-6);
      expect(trippedAt).toBeLessThan(1.8 + 1 / 60 + 1e-6);
    });

    it(`${hz} Hz: a DirectlyGrip picks at the same simulated time and holds the MU`, async () => {
      const { tm, beltDrive, grip } = await beltCell(true);
      const dt = 1 / hz;
      let t = 0;
      let pickedAt = -1;
      const f = frameLoop();
      f.loop.setFixedTimeStepHz(hz);
      f.loop.onFixedUpdate = (step) => {
        if (pickedAt >= 0) return;
        beltDrive.update(step); tm.update(step); t += step;
        if (grip!.grippedMUs.length > 0) pickedAt = t;
      };
      runFrames(f, 4);
      f.loop.stop();
      expect(pickedAt).toBeGreaterThan(1.8 - 1 / 60 - 1e-6);
      expect(pickedAt).toBeLessThan(1.8 + 1 / 60 + 1e-6);
      const mu = grip!.grippedMUs[0];
      expect(mu.heldBy).toBe('grip');
      // Held: one more simulated second does not carry it along the belt.
      mu.node.updateWorldMatrix(true, false);
      const z0 = mu.node.getWorldPosition(new Vector3()).z;
      for (let i = 0; i < hz; i++) { beltDrive.update(dt); tm.update(dt); }
      mu.node.updateWorldMatrix(true, false);
      expect(Math.abs(mu.node.getWorldPosition(new Vector3()).z - z0)).toBeLessThan(1e-6);
    });
  }
});
