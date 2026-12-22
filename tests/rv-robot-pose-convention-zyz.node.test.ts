// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import {
  POSE_CONVENTIONS, type PoseConvention, poseConventionOf, poseFromConvention, poseToConvention,
} from '../src/core/engine/rv-robot-pose-convention';

const ZYZ = 'ZUpEulerZYZ';
const rad = Math.PI / 180;
const M = [[-1, 0, 0], [0, -1, 0], [0, 0, 1]];

// Independent matrix oracle, no three.js or production quaternion arithmetic.
// https://content.helpme-codesys.com/en/libs/SM3_Robotics/Current/SM3_Robotics/Basic-types/MC_COORD_REF.html
function multiply(left: number[][], right: number[][]): number[][] {
  return left.map(row => [0, 1, 2].map(j =>
    row.reduce((sum, entry, k) => sum + entry * right[k][j], 0)));
}

function rotation(axis: 'x' | 'y' | 'z', degrees: number): number[][] {
  const c = Math.cos(degrees * rad), s = Math.sin(degrees * rad);
  switch (axis) {
    case 'x': return [[1, 0, 0], [0, c, -s], [0, s, c]];
    case 'y': return [[c, 0, s], [0, 1, 0], [-s, 0, c]];
    case 'z': return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
  }
}

function zyzRotation(a: number, b: number, c: number): number[][] {
  return multiply(multiply(rotation('z', a), rotation('y', b)), rotation('z', c));
}

function xyzRotation(pose: number[]): number[][] {
  return multiply(multiply(rotation('x', pose[3]), rotation('y', pose[4])), rotation('z', pose[5]));
}

function near(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((value, i) => expect(Math.abs(actual[i] - value)).toBeLessThan(1e-9));
}

describe('ZUpEulerZYZ at the ST boundary', () => {
  it('recognizes the wire value and retains the legacy fallback', () => {
    expect(POSE_CONVENTIONS).toContain(ZYZ);
    expect(poseConventionOf(ZYZ)).toBe(ZYZ);
    expect(poseConventionOf(undefined)).toBe('YUpEulerXYZ');
    expect(poseConventionOf('unknown')).toBe('YUpEulerXYZ');
  });

  it('passes unknown conventions through even after a previous rotation', () => {
    const unknown = 'unknown' as PoseConvention;
    const pose = [1, 2, 3, 4, 5, 6, 456];
    for (const convert of [poseFromConvention, poseToConvention]) {
      const out = [0, 0, 0, 0, 0, 0, 123];
      convert([450, 120, 300, 30, 90, 0], ZYZ, out);
      expect(convert(pose, unknown, out)).toEqual([1, 2, 3, 4, 5, 6, 123]);
    }
  });

  it('maps the CODESYS two-link example (+90°, 0°) to the same frame as ZYX', () => {
    // https://content.helpme-codesys.com/en/CODESYS%20SoftMotion/_sm_coordinate_systems.html
    // Both links point along +Y in MCS. Choose a combined length of 300 mm.
    for (const convention of [ZYZ, 'ZUpEulerZYX'] as const) {
      near(poseFromConvention([0, 300, 0, 90, 0, 0], convention, []), [0, -300, 0, 0, 0, 90]);
    }
  });

  it('maps the translated CODESYS pose with B = 90 degrees into glTF', () => {
    const pose = [450, 120, 300, 30, 90, 0];
    const st = zyzRotation(30, 90, 0);
    const gltf = poseFromConvention(pose, ZYZ, []);
    // M t negates X and Y, while the rotation changes basis on both sides.
    expect(gltf.slice(0, 3)).toEqual([-450, -120, 300]);
    near(xyzRotation(gltf).flat(), multiply(multiply(M, st), M).flat());
  });

  it('preserves the rotation for negative B even when the returned angles differ', () => {
    const pose = [450, 120, 300, 30, -42, 53];
    const gltf = poseFromConvention(pose, ZYZ, []);
    const st = zyzRotation(30, -42, 53);
    near(xyzRotation(gltf).flat(), multiply(multiply(M, st), M).flat());
    const back = poseToConvention(gltf, ZYZ, []);
    expect(back.slice(0, 3)).toEqual(pose.slice(0, 3));
    near(zyzRotation(back[3], back[4], back[5]).flat(), st.flat());
  });

  it('matches M Rz(A) Ry(B) Rz(C) M and round-trips the grid in place', () => {
    for (const a of [-155, 0, 30, 90, 167]) {
      for (const b of [0, 0.1, 42, 90, 126, 179.9, 180]) {
        for (const c of [-121, 0, 53, 90]) {
          const pose = [450, 120, 300, a, b, c, 789];
          const st = zyzRotation(a, b, c);
          const expected = multiply(multiply(M, st), M);
          poseFromConvention(pose, ZYZ, pose);
          expect(pose.slice(0, 3)).toEqual([-450, -120, 300]);
          expect(pose[6]).toBe(789);
          near(xyzRotation(pose).flat(), expected.flat());
          poseToConvention(pose, ZYZ, pose);
          expect(pose[6]).toBe(789);
          if (b === 0 || b === 180) {
            const angle = a + (b === 0 ? c : -c);
            expect(pose[5]).toBe(0);
            // +180 and -180 are the same rotation.
            near([pose[4], (pose[3] - angle + 540) % 360 - 180], [b, 0]);
          } else {
            near(pose.slice(0, 6), [450, 120, 300, a, b, c]);
          }
        }
      }
    }
  });

  it('leaves a separate output rail untouched in both directions', () => {
    const out = new Float64Array(7);
    out[6] = 123;
    for (const convert of [poseFromConvention, poseToConvention]) {
      convert([1, 2, 3, 4, 5, 6, 456], ZYZ, out);
      expect(out[6]).toBe(123);
    }
  });
});
