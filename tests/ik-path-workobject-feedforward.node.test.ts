// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { chainToPose, poseToChain } from '../src/core/engine/rv-robot-pose';
import { createPosePredictor, predictWorkObject, resetPosePredictor, workObjectPose } from '../src/core/engine/rv-ik-path-workobject';

const Z = new Vector3(0, 0, 1), identity = new Quaternion();
describe('V9/M1 one-tick feed-forward measurement', () => {
  for (const dt of [0.004, 0.0167]) for (const v of [0.25, 0.5, 1]) {
    it(`constant ${v} m/s at ${dt}s stays below 0.1 mm`, () => {
      const s = createPosePredictor(), p = new Vector3(), q = new Quaternion();
      let worst = 0;
      for (let k = 0; k < 720; k++) {
        predictWorkObject(s, new Vector3(v * k * dt, 0, 0), identity, dt, p, q);
        if (k) worst = Math.max(worst, Math.abs(p.x - v * (k + 1) * dt) * 1000);
      }
      expect(worst).toBeLessThan(0.1);
    });
  }
  for (const dt of [0.004, 0.0167]) for (const a of [1, 2, 5]) {
    it(`acceleration ${a} m/s² at ${dt}s meets 1.1*a*dt² + 0.05 mm`, () => {
      const s = createPosePredictor(), p = new Vector3(), q = new Quaternion();
      let worst = 0;
      for (let k = 0; k < 720; k++) {
        predictWorkObject(s, new Vector3(0.5 * a * (k * dt) ** 2, 0, 0), identity, dt, p, q);
        if (k) worst = Math.max(worst, Math.abs(p.x - 0.5 * a * ((k + 1) * dt) ** 2) * 1000);
      }
      expect(worst).toBeLessThanOrEqual(1.1 * a * dt * dt * 1000 + 0.05);
      if (a <= 2) expect(worst).toBeLessThan(1);
    });
  }
  it('first sample after a gap/reset/rebind does not extrapolate', () => {
    const s = createPosePredictor(), p = new Vector3(), q = new Quaternion();
    for (const reason of ['gap', 'reset', 'jump', 'binding-change', 'restart']) {
      predictWorkObject(s, new Vector3(1, 0, 0), identity, 0.01, p, q);
      predictWorkObject(s, new Vector3(1.01, 0, 0), identity, 0.01, p, q);
      resetPosePredictor(s);
      const raw = new Vector3(7, 2, 3), rotation = new Quaternion().setFromAxisAngle(Z, 1);
      predictWorkObject(s, raw, rotation, 0.0167, p, q);
      expect(p.toArray(), reason).toEqual(raw.toArray()); expect(q.angleTo(rotation)).toBeLessThan(1e-7);
      expect(s.validTicks).toBe(1);
    }
  });
  it('rotating frame at r=500 mm has no constant-angular-speed lag, including ±180° wrap', () => {
    const s = createPosePredictor(), p = new Vector3(), q = new Quaternion(), dt = 0.0167, omega = 0.8;
    const offset = new Vector3(0.5, 0, 0);
    for (let k = 0; k < 720; k++) {
      const angle = 179 * Math.PI / 180 + omega * k * dt;
      const raw = new Quaternion().setFromAxisAngle(Z, angle);
      const values = chainToPose([0, 0, 0], raw.toArray());
      const decoded = poseToChain(values);
      predictWorkObject(s, new Vector3(), new Quaternion().fromArray(decoded.quat), dt, p, q);
      if (k) {
        const expected = offset.clone().applyAxisAngle(Z, angle + omega * dt);
        expect(offset.clone().applyQuaternion(q).distanceTo(expected) * 1000).toBeLessThan(0.1);
      }
    }
  });
  it('scales quaternion increments and translation with varying dt', () => {
    const s = createPosePredictor(), p = new Vector3(), q = new Quaternion();
    let time = 0, previousDt = 0.004;
    for (let k = 0; k < 200; k++) {
      const dt = k % 2 ? 0.0167 : 0.004;
      if (k) time += previousDt;
      predictWorkObject(s, new Vector3(time, 0, 0), new Quaternion().setFromAxisAngle(Z, time), dt, p, q);
      if (k) {
        expect(Math.abs(p.x - time - dt)).toBeLessThan(1e-10);
        expect(q.angleTo(new Quaternion().setFromAxisAngle(Z, time + dt))).toBeLessThan(1e-7);
      }
      previousDt = dt;
    }
  });
  it('an unchanged sample is standstill; restarting estimates only the new interval', () => {
    const s = createPosePredictor(), p = new Vector3(), q = new Quaternion();
    for (const x of [0, 0.01, 0.01, 0.01]) predictWorkObject(s, new Vector3(x, 0, 0), identity, 0.01, p, q);
    expect(p.x).toBe(0.01);
    predictWorkObject(s, new Vector3(0.02, 0, 0), identity, 0.01, p, q);
    expect(p.x).toBeCloseTo(0.03, 12);
  });
  it.each([1, 2, 5])('angular acceleration %s rad/s² at r=500 mm meets alpha*dt²*r + 0.05 mm', alpha => {
    const dt = 0.0167, s = createPosePredictor(), p = new Vector3(), q = new Quaternion(), r = new Vector3(0.5, 0, 0);
    for (let k = 0; k < 200; k++) {
      const angle = 0.5 * alpha * (k * dt) ** 2;
      predictWorkObject(s, new Vector3(), new Quaternion().setFromAxisAngle(Z, angle), dt, p, q);
      if (k) {
        const expected = r.clone().applyAxisAngle(Z, 0.5 * alpha * ((k + 1) * dt) ** 2);
        expect(r.clone().applyQuaternion(q).distanceTo(expected) * 1000).toBeLessThanOrEqual(alpha * dt * dt * 500 + 0.05);
      }
    }
  });
  it('consumes exactly the PoseSignals inverse for general World Euler poses', () => {
    const values = [120, -450, 789, 30, -61, 179], p = new Vector3(), q = new Quaternion();
    workObjectPose(values, p, q);
    const expected = poseToChain(values);
    expect(p.toArray()).toEqual(expected.pos); expect(q.angleTo(new Quaternion().fromArray(expected.quat))).toBeLessThan(1e-7);
  });
});
