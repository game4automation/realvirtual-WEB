// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Euler, Quaternion } from 'three';
import { composeRobotExportPoses, gltfPoseToExport, quaternionToEulerZYX,
  type Quat, type Vec3 } from '../src/core/robot-program/rv-robot-coord';
import { maxRotDiff, mul, posOf, quatToM4, referenceVendor } from './helpers/robot-coord-reference';

function pose(t: [number, number, number], r: [number, number, number]) {
  const q = new Quaternion().setFromEuler(new Euler(...r, 'ZYX'));
  return { pos: t, quat: q.toArray() as [number, number, number, number] };
}
function mapped(p: ReturnType<typeof pose>) {
  const e = gltfPoseToExport(p.pos, p.quat);
  return quatToM4(e.RotationQuat, e.PositionMm);
}
function check(a: number[], b: number[]) {
  expect(maxRotDiff(a, b)).toBeLessThan(1e-9);
  expect(Math.hypot(...posOf(a).map((v, i) => v - posOf(b)[i]))).toBeLessThan(1e-6);
}

// E1, plan-2842 §2.5 / §9.1. Same C = 0 convention as rv-robot-pose-convention.
describe('ZYX export at and near both poles', () => {
  const radians = Math.PI / 180;
  const fromDegrees = ([c, b, a]: Vec3) =>
    new Quaternion().setFromEuler(new Euler(c * radians, b * radians, a * radians, 'ZYX'));
  function errorDegrees(q: Quat, euler: Vec3) {
    // atan2 on the relative rotation resolves tiny errors that acos(dot) loses.
    const d = fromDegrees(euler).invert().multiply(new Quaternion(...q).normalize());
    return 2 * Math.atan2(Math.hypot(d.x, d.y, d.z), Math.abs(d.w)) / radians;
  }

  it('keeps the coupled angle under normalization, sign changes and frame composition', () => {
    const q: Quat = [0.5, 0.5, -0.5, 0.5];
    const h = Math.SQRT1_2;
    const composed = composeRobotExportPoses(
      { PositionMm: [0, 0, 0], RotationQuat: [0, 0, -h, h] },
      { PositionMm: [0, 0, 0], RotationQuat: [0, h, 0, h] });
    for (const input of [q, ...[0.99999998, 2, -1].map(s => q.map(v => s * v) as Quat), composed.RotationQuat]) {
      const { euler, gimbalLock } = quaternionToEulerZYX(input);
      expect(euler.map(v => +v.toFixed(9))).toEqual([0, 90, -90]);
      expect(gimbalLock).toBe(true);
      expect(errorDegrees(input, euler)).toBeLessThan(1e-9);
    }
  });

  it('round-trips the D11 grid including both sides of cos(B) = 1e-7', () => {
    const offsets = [0, 1e-9, 5.7e-6, 0.9e-7 / radians, 1.1e-7 / radians, 1e-5, 0.1];
    for (const b of [0, 45, ...offsets.flatMap(d => [90 - d, d - 90])]) {
      for (let a = -170; a <= 170; a += 37) for (let c = -170; c <= 170; c += 37) {
        const q = fromDegrees([c, b, a]).toArray() as Quat;
        const { euler, gimbalLock } = quaternionToEulerZYX(q);
        expect(gimbalLock).toBe(Math.abs(b) > 89);
        expect(errorDegrees(q, euler), `A=${a}, B=${b}, C=${c}`).toBeLessThan(1e-5);
      }
    }
  });

  it('rejects zero and non-finite quaternions', () => {
    for (const x of [0, NaN, Infinity]) expect(() => quaternionToEulerZYX([x, 0, 0, 0])).toThrow();
  });
});

describe('Option A: common E(T) for frames, tools and targets', () => {
  it('maps a tilted non-axial tool against independent row-major matrices (red before Option A)', () => {
    const tool = pose([0.01, 0.02, 0.15], [0.3, -0.5, 0.7]);
    check(mapped(tool), referenceVendor(quatToM4(tool.quat, tool.pos)));
  });

  it('composes frame * target and flange * tool exactly as independently baked poses', () => {
    const frame = pose([0.31, -0.12, 0.47], [0.4, -0.6, 1.5]);
    const local = pose([0.1, 0.023, -0.057], [2.8, 0.2, -0.7]);
    const tool = pose([0.01, 0.02, 0.15], [0.3, -0.5, 0.7]);
    for (const pair of [[frame, local], [local, tool]]) {
      const [a, b] = pair;
      check(mul(mapped(a), mapped(b)), referenceVendor(mul(quatToM4(a.quat, a.pos), quatToM4(b.quat, b.pos))));
    }
  });

  it('maps identity, half turns and near-half turns without snapping the rotation', () => {
    const w = 1e-7;
    for (const q of [[0, 0, 0, 1], [1, 0, 0, 0], [0.6, 0.8, 0, 0], [0, 0, -1, 0],
      [Math.sqrt(1 - w * w), 0, 0, w], [0, w, 0, Math.sqrt(1 - w * w)]] as const) {
      const t = [0.125, -0.25, 0.375] as const;
      const out = gltfPoseToExport(t, q);
      check(quatToM4(out.RotationQuat, out.PositionMm), referenceVendor(quatToM4(q, t)));
    }
    for (const sign of [1, -1]) {
      const p = pose([0, 0, 0], [2.8, 0.2, -0.7]);
      const q = p.quat.map(v => sign * v) as [number, number, number, number];
      const out = gltfPoseToExport(p.pos, q).RotationQuat;
      [-q[0], -q[1], q[2], q[3]].forEach((v, i) => expect(out[i]).toBeCloseTo(v, 12));
      check(quatToM4(out, [0, 0, 0]), referenceVendor(quatToM4(q, [0, 0, 0])));
    }
  });
});
