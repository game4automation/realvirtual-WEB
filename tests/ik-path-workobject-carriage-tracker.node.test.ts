// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carriageStopSpeed, stepCarriageTracker } from '../src/core/engine/rv-carriage-tracker';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { resolveAxisPositions } from '../src/core/engine/rv-axis-angle-utils';
import { poseToChain } from '../src/core/engine/rv-robot-pose';
import { computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import * as authoring from '../src/core/engine/rv-ik-authoring';
import { clampCarriage, carriageTarget, coupledPathState, createPosePredictor, predictWorkObject, workObjectHomeWorld } from '../src/core/engine/rv-ik-path-workobject';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';


// Original Ratio pipeline: shared PLC pose convention, predictor and projection,
// then the legacy clamp or P2a main's unchanged K2, and the Cartesian IK double.
// This oracle does not call P2b's filter, ladder or runtime tick.
function legacyClampRun(h: ReturnType<typeof workobjectRig>) {
  const predictor = createPosePredictor(), position = new Vector3(), rotation = new Quaternion();
  const predicted = new Vector3(), predictedRotation = new Quaternion(), unit = new Vector3(1, 1, 1);
  const home = workObjectHomeWorld(h.path, new Matrix4());
  const relative = home.clone().invert().multiply(h.path.targets[0].node.matrixWorld);
  const taught = new Vector3().setFromMatrixPosition(home.clone().multiply(relative)).multiplyScalar(1000);
  predictWorkObject(predictor, position, rotation, 0.01, predicted, predictedRotation);
  // P2a main's accelerated branch: the original K2 directly follows the
  // unfiltered projection, with one candidate per tick.
  const tracker = { ...coupledPathState(h.path)!.tracker }, candidate = { ...tracker };
  return (source: number) => {
    const pose = poseToChain([source, 0, 0, 0, 0, 0]);
    position.fromArray(pose.pos); rotation.fromArray(pose.quat).normalize();
    predictWorkObject(predictor, position, rotation, 0.01, predicted, predictedRotation);
    const world = new Matrix4().compose(predicted, predictedRotation, unit).multiply(relative);
    const frame = computeExternalAxisFrame(externalAxisOf(h.robot)!)!;
    const axis = new Vector3().fromArray(frame.direction).transformDirection(frame.f0World);
    const target = new Vector3().setFromMatrixPosition(world).multiplyScalar(1000);
    let desired = carriageTarget('Ratio', h.path.CarriageFollowRatio,
      h.path.targets[0].ExternalAxisPos, target, taught, axis, { value: 0 });
    // P2a's stroke noise snapping precedes its tracker/clamp.
    if (h.rail.UseLimits && desired >= h.rail.LowerLimit - 0.01 && desired <= h.rail.UpperLimit + 0.01)
      desired = Math.max(h.rail.LowerLimit, Math.min(h.rail.UpperLimit, desired));
    let rail: number;
    if (h.rail.UseAcceleration && h.rail.Acceleration > 0) {
      stepCarriageTracker(tracker, desired, { vmax: Math.abs(h.rail.TargetSpeed), accel: h.rail.Acceleration,
        lower: h.rail.UseLimits ? h.rail.LowerLimit : undefined,
        upper: h.rail.UseLimits ? h.rail.UpperLimit : undefined }, 0.01, candidate);
      rail = candidate.e; Object.assign(tracker, candidate);
    } else rail = clampCarriage(desired, h.rail, 0.01);
    const solve = vi.mocked(authoring.solveRobotToWorldPose).getMockImplementation()!;
    const result = solve(h.robot, world, h.joints.map(d => d.currentPosition), undefined,
      { external: { mode: 'Fixed', valueMm: rail } });
    expect(result.reachable).toBe(true);
    const angles = resolveAxisPositions(result.angles, h.joints, [], h.joints.map(d => d.currentPosition));
    expect(angles).not.toBeNull();
    return [rail, ...angles!];
  };
}
function expectLegacyCommit(h: ReturnType<typeof workobjectRig>, expected: number[]) {
  const actual = [h.rail.currentPosition, ...h.joints.map(d => d.currentPosition)];
  actual.forEach((value, i) => expect(Object.is(value, expected[i]), `axis ${i}`).toBe(true));
}


const cases = [
  { name: '1 mm', ref: (_t: number) => 1, v0: 0, upper: Infinity, reversals: 0 },
  { name: '0.37 mm', ref: (_t: number) => 0.37, v0: 0, upper: Infinity, reversals: 0 },
  { name: '400 mm', ref: (_t: number) => 400, v0: 0, upper: Infinity, reversals: 0 },
  { name: 'velocity away', ref: (_t: number) => 50, v0: -300, upper: Infinity, reversals: 1 },
  { name: 'ramp', ref: (t: number) => Math.min(200, 100 * t), v0: 0, upper: Infinity, reversals: 0 },
  { name: 'step back', ref: (t: number) => t < 1 ? 300 : 100, v0: 0, upper: Infinity, reversals: 1 },
  { name: 'stroke', ref: (_t: number) => 300, v0: 0, upper: 250, reversals: 0 },
];
for (const dt of [1 / 60, 1 / 240]) describe(`K2 dt=${dt}`, () => {
  it.each(cases)('$name', test => {
    const state = { e: 0, v: test.v0, primed: true }, out = { ...state };
    const limits = { vmax: 600, accel: 500, upper: test.upper };
    let previousVelocity = test.v0, sign = Math.sign(test.v0), reversals = 0;
    let maxAcceleration = 0, overshoot = 0;
    for (let k = 0; k < Math.round(12 / dt); k++) {
      const ref = test.ref(k * dt), before = { ...state };
      stepCarriageTracker(state, ref, limits, dt, out);
      expect(state).toEqual(before);
      expect(Number.isFinite(out.e)).toBe(true);
      expect(out.e).toBeLessThanOrEqual(test.upper);
      const velocity = (out.e - state.e) / dt;
      maxAcceleration = Math.max(maxAcceleration, Math.abs(velocity - previousVelocity) / dt);
      previousVelocity = velocity;
      if (Math.abs(velocity) > 1e-8) {
        const nextSign = Math.sign(velocity);
        if (sign && nextSign !== sign) reversals++;
        sign = nextSign;
      }
      // A retreating target may start inside the unavoidable braking distance.
      // Its initial positive velocity is not overshoot caused by the regulator.
      if (test.name !== 'step back' || k * dt > 3)
        overshoot = Math.max(overshoot, out.e - Math.min(ref, test.upper));
      Object.assign(state, out);
    }
    expect(overshoot).toBeLessThanOrEqual(1e-6);
    expect(maxAcceleration).toBeLessThanOrEqual(limits.accel * (1 + 1e-9) + 1e-6);
    expect(reversals).toBe(test.reversals);
    expect(state.e).toBeCloseTo(Math.min(test.ref(12), test.upper), 6);
    expect(Math.abs(state.v)).toBeLessThan(1e-8);
  });
});
it.each([1 / 60, 1 / 240])('brakes against the lower stroke at dt=%s', dt => {
  const state = { e: 0, v: 0, primed: true }, out = { ...state };
  for (let k = 0; k < Math.round(12 / dt); k++) {
    stepCarriageTracker(state, -300, { vmax: 600, accel: 500, lower: -250 }, dt, out);
    expect(Number.isFinite(out.e)).toBe(true);
    expect(out.e).toBeGreaterThanOrEqual(-250);
    Object.assign(state, out);
  }
  expect(state.e).toBeCloseTo(-250, 6);
});
it('discarding a candidate does not consume controller time', () => {
  const state = { e: 10, v: 20, primed: true };
  const first = { ...state }, retry = { ...state };
  const limits = { vmax: 600, accel: 500 };
  stepCarriageTracker(state, 50, limits, 1 / 60, first);
  stepCarriageTracker(state, 50, limits, 1 / 60, retry);
  expect(retry).toEqual(first);
  expect(state).toEqual({ e: 10, v: 20, primed: true });
});
it('has a signed exact landing speed and zero at zero distance', () => {
  expect(carriageStopSpeed(0, 500, 1 / 60)).toBe(0);
  expect(carriageStopSpeed(-0.37, 500, 1 / 60)).toBe(-carriageStopSpeed(0.37, 500, 1 / 60));
});
describe('coupled rail transaction', () => {
  beforeEach(() => { installWorkObjectRig(); });
  afterEach(() => { disposeWorkObjectRigs(); });
  function rig() {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 1;
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true);
    h.rail.UseAcceleration = true; h.rail.Acceleration = 500; h.rail.TargetSpeed = 600;
    return h;
  }
  it('without acceleration commits exactly the legacy clamp result', () => {
    const h = rig(); h.rail.UseAcceleration = false;
    const legacy = legacyClampRun(h);
    const expected = legacy(1);
    h.set('WorkObjectX', 1); h.tick();
    expectLegacyCommit(h, expected);
  });
  it('rejects a proposal without moving any axis', () => {
    const h = rig();
    h.set('WorkObjectX', 1); h.control.reject = true;
    const before = h.all.map(d => d.currentPosition);
    h.tick();
    expect(h.all.map(d => d.currentPosition)).toEqual(before);
    expect(h.bool('TrackFault')).toBe(true);
  });
});

it('accepts a negative half ratio', () => {
  expect(carriageTarget('Ratio', -0.5, 10, new Vector3(100, 0, 0), new Vector3(),
    new Vector3(1, 0, 0), { value: 0 })).toBe(-40);
});
describe('candidate rollback after a committed tick', () => {
  beforeEach(installWorkObjectRig);
  afterEach(disposeWorkObjectRigs);
  it.each(['IK', 'authority'])('retains the committed tracker on %s failure', failure => {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 1;
    h.rail.UseAcceleration = true; h.rail.Acceleration = 500;
    h.path.startPath(); h.until(() => h.bool('InSync'));
    const before = { ...coupledPathState(h.path)!.tracker };
    const positions = h.all.map(d => d.currentPosition);
    if (failure === 'IK') h.control.reject = true;
    else {
      const spy = vi.mocked(authoring.solveRobotToWorldPose), solve = spy.getMockImplementation()!;
      spy.mockImplementationOnce((...args) => { const result = solve(...args); h.joints[0].liveControlled = true; return result; });
    }
    h.set('WorkObjectX', 1); h.tick();
    expect(coupledPathState(h.path)!.tracker).toEqual(before);
    expect(h.all.map(d => d.currentPosition)).toEqual(positions);
    expect(h.bool('TrackFault')).toBe(true);
  });
});

it('declares signed ratio bounds and all three carriage modes in the schema', async () => {
  const { loadSchemaFromSpec } = await import('../src/core/engine/rv-component-registry');
  const schema = loadSchemaFromSpec('IKPath');
  expect(schema.CarriageFollowRatio.min).toBe(-1);
  expect(schema.CarriageFollowRatio.max).toBe(1);
  expect(schema.CarriageFollowMode.enumMap).toEqual({ Off: 'Off', Ratio: 'Ratio', External: 'External' });
});

describe('unaccelerated main golden arithmetic', () => {
  beforeEach(installWorkObjectRig);
  afterEach(disposeWorkObjectRigs);
  it('preserves rail and compensating arm values at every tick', () => {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 0.6;
    h.rail.UseAcceleration = false; h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true);
    const legacy = legacyClampRun(h);
    for (let k = 1; k <= 120; k++) {
      const source = Math.sin(k / 20) * 2;
      const expected = legacy(source);
      h.set('WorkObjectX', source); h.tick();
      expectLegacyCommit(h, expected);
    }
  });
});

describe('P2b zero-lag and disabled-reserve main golden arithmetic', () => {
  beforeEach(installWorkObjectRig);
  afterEach(disposeWorkObjectRigs);
  it.each([false, true])('preserves every rail and arm bit, UseAcceleration=%s', acceleration => {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 0.6;
    h.path.CarriageLag = 0; h.path.CarriageReserve = false;
    h.rail.UseAcceleration = acceleration; h.rail.Acceleration = 500;
    h.rail.LowerLimit = -1; h.rail.UpperLimit = 1;
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true);
    const main = legacyClampRun(h);
    let previousSource = 0;
    for (let k = 0; k < 240; k++) {
      // Stillstand, tiny remainder, reversals and both stroke endpoints.
      const desired = k < 30 ? 0 : k < 60 ? 1e-5 : Math.sin((k - 60) * Math.PI / 60);
      const source = (desired / 0.6 + previousSource) / 2;
      previousSource = source;
      const expected = main(source);
      h.set('WorkObjectX', source); h.tick(); expectLegacyCommit(h, expected);
    }
  });
});

it('respects acceleration when TargetSpeed is reduced during motion', () => {
  const state = { e: 0, v: 300, primed: true }, out = { ...state };
  stepCarriageTracker(state, 1000, { vmax: 100, accel: 500 }, 0.01, out);
  expect(Math.abs(out.v - state.v) / 0.01).toBeLessThanOrEqual(500 + 1e-6);
});
describe('tracker resumes from measured rail position', () => {
  beforeEach(installWorkObjectRig);
  afterEach(disposeWorkObjectRigs);
  it.each(['Off', 'UseAcceleration'] as const)('reprimes after a tick with %s disabled', disabled => {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 1;
    h.rail.UseAcceleration = true; h.rail.Acceleration = 500;
    h.path.startPath(); h.until(() => h.bool('InSync'));
    h.set('WorkObjectX', 10); h.tick();
    expect(coupledPathState(h.path)!.tracker.primed).toBe(true);
    if (disabled === 'Off') h.path.CarriageFollowMode = 'Off';
    else h.rail.UseAcceleration = false;
    h.set('WorkObjectX', 20); h.tick();
    expect(coupledPathState(h.path)!.tracker.primed).toBe(false);
    const measured = h.rail.currentPosition;
    h.path.CarriageFollowMode = 'Ratio'; h.rail.UseAcceleration = true;
    h.tick();
    expect(Math.abs(h.rail.currentPosition - measured)).toBeLessThanOrEqual(500 * 0.01 ** 2 + 1e-9);
  });
});
