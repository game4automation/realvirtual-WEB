// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as authoring from '../src/core/engine/rv-ik-authoring';
import { coupledPathState } from '../src/core/engine/rv-ik-path-workobject';
import { stepCarriageTracker } from '../src/core/engine/rv-carriage-tracker';
import { disposeWorkObjectRigs, installWorkObjectRig, workobjectRig } from './helpers/workobject-rig';
import { workobjectDocument } from './helpers/workobject-document';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);
function rig() {
  const h = workobjectRig({ rail: true, points: [20] });
  h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 0.5;
  h.path.CarriageLag = 0.3;
  h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  return h;
}
it('filters a step to 1-exp(-1) after one time constant, within one tick', () => {
  const h = rig(); h.set('WorkObjectX', 10);
  // M1 predicts the first edge twice. Begin the time-constant measurement
  // once its input has become constant, using the actual committed initial lag.
  h.tick(); h.tick();
  const initial = h.path.carriageTracking!;
  const start = initial.e_lag, target = initial.e_ref;
  for (let k = 0; k < 30; k++) h.tick();
  expect(h.path.carriageTracking!.e_lag).toBeCloseTo(start + (1 - Math.exp(-1)) * (target - start), 10);
});
it.each([-1, NaN].flatMap(lag => [false, true].map(reserve => ({ lag, reserve }))))(
  'treats inactive Lag=$lag with Reserve=$reserve exactly like Lag 0', ({ lag, reserve }) => {
    const run = (value: number) => {
      const h = rig(); h.path.CarriageLag = value; h.path.CarriageReserve = reserve;
      const samples = [];
      for (let k = 0; k < 60; k++) {
        h.set('WorkObjectX', k < 20 ? 10 : k < 40 ? -5 : 0); h.tick();
        const tracking = { ...h.path.carriageTracking! };
        expect(Object.values(tracking).every(Number.isFinite)).toBe(true);
        expect(tracking.e_lag).toBe(tracking.e_ref);
        expect(h.bool('TrackFault')).toBe(false);
        samples.push({ ...tracking, step: coupledPathState(h.path)!.reserveStep,
          hold: coupledPathState(h.path)!.reserveHoldTicks, positions: h.all.map(d => d.currentPosition) });
      }
      return samples;
    };
    expect(run(lag)).toEqual(run(0));
  });
it.each(['IK', 'authority'] as const)('rolls back lag, reserve and tracker together on %s failure', failure => {
  const h = rig(); h.path.CarriageReserve = true;
  const before = { ...h.path.carriageTracking! }, tracker = { ...coupledPathState(h.path)!.tracker };
  const axes = h.all.map(d => d.currentPosition);
  if (failure === 'IK') h.control.reject = true;
  else {
    const spy = vi.mocked(authoring.solveRobotToWorldPose), solve = spy.getMockImplementation()!;
    spy.mockImplementationOnce((...args) => { const result = solve(...args); h.joints[0].liveControlled = true; return result; });
  }
  h.set('WorkObjectX', 1); h.tick();
  expect(h.path.carriageTracking).toEqual(before);
  expect(coupledPathState(h.path)!.tracker).toEqual(tracker);
  expect(h.all.map(d => d.currentPosition)).toEqual(axes);
});

/** Reach rung 2 through actual failed IK probes, then control recovery probes. */
function reserveRig(lag = 0) {
  const h = rig(); h.path.CarriageLag = lag; h.path.CarriageReserve = true;
  h.rail.TargetSpeed = 1e6; h.rail.UseAcceleration = false;
  h.set('WorkObjectX', 10); h.tick(); h.tick();
  const reference = h.path.carriageTracking!.e_ref;
  const spy = vi.mocked(authoring.solveRobotToWorldPose), solve = spy.getMockImplementation()!;
  const probes = { acceptAll: false };
  spy.mockImplementation((...args) => {
    const result = solve(...args), rail = args[4]!.external!.valueMm!;
    return probes.acceptAll || Math.abs(rail - 2 * reference) <= Math.abs(reference) * 0.25 + 1e-8
      ? result : { ...result, reachable: false, angles: null };
  });
  h.tick();
  expect(coupledPathState(h.path)!.reserveStep).toBe(2);
  expect(coupledPathState(h.path)!.reserveHoldTicks).toBe(0);
  return { h, probes, spy };
}

it.each(['IK', 'authority'] as const)('preserves rung 2 and seven recovery successes on %s rollback', failure => {
  const { h, probes, spy } = reserveRig(); probes.acceptAll = true;
  for (let k = 0; k < 7; k++) h.tick();
  const state = coupledPathState(h.path)!;
  expect(state.reserveStep).toBe(2); expect(state.reserveHoldTicks).toBe(7);
  const before = { ...h.path.carriageTracking! }, tracker = { ...state.tracker };
  const axes = h.all.map(d => d.currentPosition);
  if (failure === 'IK') h.control.reject = true;
  else {
    const solve = spy.getMockImplementation()!;
    spy.mockImplementationOnce((...args) => {
      const result = solve(...args); h.joints[0].liveControlled = true; return result;
    });
  }
  const solves = h.control.solves; h.tick();
  expect(h.control.solves - solves).toBeLessThanOrEqual(4);
  expect(state.fault).toBe(failure === 'IK' ? 'ikpath-workobject-unreachable' : 'ikpath-workobject-authority');
  expect(state.reserveStep).toBe(2); expect(state.reserveHoldTicks).toBe(7);
  expect(h.path.carriageTracking).toEqual(before); expect(state.tracker).toEqual(tracker);
  expect(h.all.map(d => d.currentPosition)).toEqual(axes);
});

it.each([0, -1, NaN])('restarts all 15 recovery successes after a failed back-probe with inactive Lag=%s', lag => {
  const { h, probes } = reserveRig(lag); probes.acceptAll = true;
  const state = coupledPathState(h.path)!;
  for (let k = 0; k < 10; k++) h.tick();
  expect(state.reserveStep).toBe(2); expect(state.reserveHoldTicks).toBe(10);
  probes.acceptAll = false;
  let solves = h.control.solves; h.tick();
  expect(h.control.solves - solves).toBe(2);
  expect(state.reserveStep).toBe(2); expect(state.reserveHoldTicks).toBe(0);
  expect(h.bool('TrackFault')).toBe(false);
  probes.acceptAll = true;
  for (let k = 1; k < 15; k++) {
    solves = h.control.solves; h.tick();
    expect(h.control.solves - solves).toBe(2);
    expect(state.reserveStep).toBe(2); expect(state.reserveHoldTicks).toBe(k);
  }
  h.tick();
  expect(state.reserveStep).toBe(1); expect(state.reserveHoldTicks).toBe(0);
});
it.each(['CarriageLag', 'CarriageReserve'] as const)('reprimes on edit, undo and redo of %s through reapply', field => {
  const h = rig(); h.set('WorkObjectX', 10); h.tick();
  for (const value of field === 'CarriageLag' ? [0.5, 0.3, 0.5] : [true, false, true]) {
    Object.assign(h.path, { [field]: value }); h.path.reapplyConfig(field);
    h.tick();
    expect(h.path.carriageTracking!.e_lag).toBe(h.path.carriageTracking!.e_ref);
  }
});
it('applies a CarriageLag document edit, undo and redo through the real schema reapply without a field', async () => {
  const h = rig();
  Object.assign(h.path.node.userData.realvirtual.IKPath, {
    CarriageFollowMode: 'Ratio', CarriageFollowRatio: 0.5, CarriageLag: 0.3, CarriageReserve: false,
  });
  const { doc } = workobjectDocument(h), state = coupledPathState(h.path)!, seq = h.path.runSeq;
  const reapply = vi.spyOn(h.path, 'reapplyConfig');
  const operations = [
    { value: 0.5, apply: () => doc.setFieldAwaited(h.prefix, 'IKPath', 'CarriageLag', 0.5, 0.3) },
    { value: 0.3, apply: () => doc.undo() },
    { value: 0.5, apply: () => doc.redo() },
  ];
  try {
    for (let k = 0; k < operations.length; k++) {
      h.set('WorkObjectX', 10 + k * 5); h.tick(); h.tick();
      expect(h.path.carriageTracking!.e_lag).not.toBe(h.path.carriageTracking!.e_ref);
      reapply.mockClear(); await operations[k].apply();
      expect(reapply.mock.calls.some(args => args.length === 0)).toBe(true);
      expect(h.path.CarriageLag).toBe(operations[k].value);
      expect(state.lagPrimed).toBe(false);
      h.tick(); h.until(() => state.lagPrimed && !h.bool('TrackFault'));
      expect(h.path.carriageTracking!.e_lag).toBe(h.path.carriageTracking!.e_ref);
      expect(coupledPathState(h.path)).toBe(state); expect(state.running).toBe(true);
      expect(h.path.runSeq).toBe(seq); expect(h.bool('TrackFault')).toBe(false);
    }
  } finally { doc.dispose(); }
});

it('reprimes in step when CarriageFollowRatio changes without reapply', () => {
  const h = rig(), seq = h.path.runSeq;
  for (const [k, ratio] of [0.25, 0.5, -0.25].entries()) {
    h.set('WorkObjectX', 10 + k * 5); h.tick(); h.tick();
    expect(h.path.carriageTracking!.e_lag).not.toBe(h.path.carriageTracking!.e_ref);
    h.path.CarriageFollowRatio = ratio; h.tick();
    expect(h.path.carriageTracking!.e_lag).toBe(h.path.carriageTracking!.e_ref);
    expect(h.path.runSeq).toBe(seq); expect(h.bool('TrackFault')).toBe(false);
  }
});
it.each(['valid', 'jump', 'binding', 'hold', 'reset'] as const)('primes after %s reset', cause => {
  const h = rig(); h.set('WorkObjectX', 5); h.tick();
  if (cause === 'valid') { h.set('WorkObjectValid', false); h.tick(); h.set('WorkObjectValid', true); }
  if (cause === 'jump') { h.path.TrackJumpLimit = 1; h.set('WorkObjectX', 10); h.tick(); }
  if (cause === 'binding') h.path.reapplyConfig('WorkObjectX');
  if (cause === 'hold' || cause === 'valid' || cause === 'jump') {
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false);
  }
  if (cause === 'reset') { h.path.reset(); h.path.startPath(); }
  // Stop on the first new commit, so this assertion covers priming itself.
  h.tick();
  h.until(() => coupledPathState(h.path)!.lagPrimed && !h.bool('TrackFault'));
  expect(h.path.carriageTracking!.e_lag).toBe(h.path.carriageTracking!.e_ref);
});
it.each([1, 2, 3])('chooses reserve step %s with at most four solves and no hysteresis chatter', wanted => {
  const h = rig(); h.path.CarriageLag = 0; h.path.CarriageReserve = true;
  // Remove rate limiting here to make the accepted ladder rung observable.
  h.rail.TargetSpeed = 1e6; h.rail.UseAcceleration = false;
  const spy = vi.mocked(authoring.solveRobotToWorldPose), solve = spy.getMockImplementation()!;
  let acceptAll = false;
  let reference = 0;
  spy.mockImplementation((...args) => {
    const result = solve(...args), rail = args[4]!.external!.valueMm!;
    const mirror = 2 * reference, threshold = Math.abs(reference) * [1, 0.5, 0.25, 0][wanted];
    return acceptAll || Math.abs(rail - mirror) <= threshold + 1e-8 ? result : { ...result, reachable: false, angles: null };
  });
  h.set('WorkObjectX', 10);
  // Let M1's edge pass with all probes accepted before exercising the stationary input.
  acceptAll = true; h.tick(); h.tick(); reference = h.path.carriageTracking!.e_ref; acceptAll = false;
  let count = h.control.solves; h.tick();
  expect(h.control.solves - count).toBeLessThanOrEqual(4);
  expect(coupledPathState(h.path)!.reserveStep).toBe(wanted);
  expect(h.path.carriageTracking!.e).toBeCloseTo(2 * reference - [1, 0.5, 0.25, 0][wanted] * reference, 8);
  acceptAll = true;
  for (let k = 0; k < 14; k++) {
    count = h.control.solves; h.tick();
    expect(h.control.solves - count).toBeLessThanOrEqual(4);
    expect(coupledPathState(h.path)!.reserveStep).toBe(wanted);
  }
  h.tick(); expect(coupledPathState(h.path)!.reserveStep).toBe(wanted - 1);
  h.tick(); expect(coupledPathState(h.path)!.reserveStep).toBe(wanted - 1);
});
it('evaluates every reserve tracker from the committed state, rather than consuming another dt per probe', () => {
  const h = rig(); h.path.CarriageLag = 0; h.path.CarriageReserve = true;
  h.rail.UseAcceleration = true; h.rail.Acceleration = 500;
  const before = { e: h.rail.currentPosition, v: 0, primed: true };
  const spy = vi.mocked(authoring.solveRobotToWorldPose), solve = spy.getMockImplementation()!;
  const probes: number[] = [];
  spy.mockImplementation((...args) => {
    const result = solve(...args), rail = args[4]!.external!.valueMm!;
    probes.push(rail);
    return rail >= 0.0175 - 1e-10 ? result : { ...result, reachable: false, angles: null };
  });
  // LinearX points along -X. M1 doubles this first edge, so Ratio 0.5
  // requests +0.01 mm and the mirror requests +0.02 mm.
  h.set('WorkObjectX', -0.01); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
  expect(probes).toHaveLength(3);
  [0.01, 0.015, 0.0175].forEach((value, index) => expect(probes[index]).toBeCloseTo(value, 12));
  expect(coupledPathState(h.path)!.reserveStep).toBe(2);
  const expected = { ...before };
  stepCarriageTracker(before, 0.0175, { vmax: h.rail.TargetSpeed, accel: 500,
    lower: h.rail.LowerLimit, upper: h.rail.UpperLimit }, 0.01, expected);
  expect(coupledPathState(h.path)!.tracker.e).toBeCloseTo(expected.e, 12);
  expect(coupledPathState(h.path)!.tracker.v).toBeCloseTo(expected.v, 12);
});
it('faults when the mirror probe fails, without committing any candidate', () => {
  const h = rig(); h.path.CarriageReserve = true;
  const before = { ...h.path.carriageTracking! }, positions = h.all.map(d => d.currentPosition);
  h.control.reject = true; const solves = h.control.solves; h.tick();
  expect(h.control.solves - solves).toBeLessThanOrEqual(4);
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-unreachable');
  expect(h.path.carriageTracking).toEqual(before);
  expect(h.all.map(d => d.currentPosition)).toEqual(positions);
});
it('checks stroke on the filtered controller candidate, not on the raw reference', () => {
  const h = rig(); h.path.CarriageReserve = true;
  h.rail.LowerLimit = 0; h.rail.UpperLimit = 1;
  h.rail.UseAcceleration = true; h.rail.Acceleration = 500;
  // Move along the LinearX rail's -X direction to request beyond its upper stroke.
  h.set('WorkObjectX', -10); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
  expect(h.path.carriageTracking!.e_ref).toBeGreaterThan(h.rail.UpperLimit);
  expect(h.rail.currentPosition).toBeGreaterThan(h.rail.LowerLimit);
  expect(h.rail.currentPosition).toBeLessThanOrEqual(h.rail.UpperLimit);
});
it('exposes diagnostics on the prototype without an own snapshot key', () => {
  const h = rig();
  expect(Object.hasOwn(h.path, 'carriageTracking')).toBe(false);
  expect(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(h.path), 'carriageTracking')?.set).toBeUndefined();
  expect(Reflect.set(h.path.carriageTracking!, 'e', 1000)).toBe(false);
  expect(h.path.carriageTracking!.e).toBe(h.rail.currentPosition);
});
