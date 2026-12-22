// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Public algebra and forward kinematics only; no protected solver or private assets. */
import { describe, expect, it } from 'vitest';
import { Matrix4, Quaternion, Vector3 } from 'three';
import {
  opwForward, type OpwGeometryParams,
} from '../src/core/engine/rv-opw-adapter';
import type { RobotPose } from '../src/core/engine/rv-robot-fk';

const robots: Array<{ name: string; params: OpwGeometryParams }> = [
  { name: 'ABB IRB2400/10', params: { a1: .1, a2: -.135, b: 0, c1: .615, c2: .705, c3: .755, c4: .085 } },
  { name: 'Autonox articc6-1199', params: { a1: .15, a2: -.1, b: 0, c1: .5, c2: .4, c3: .54, c4: .0995 } },
  { name: 'KUKA KR6 R700', params: { a1: .025, a2: -.035, b: 0, c1: .4, c2: .315, c3: .365, c4: .08 } },
  // Generic coverage in place of proprietary articc6-1803 fixture data.
  { name: 'generic long arm', params: { a1: .22, a2: -.17, b: -.04, c1: .65, c2: .8, c3: .93, c4: .12 } },
  { name: 'generic negative forearm', params: { a1: -.12, a2: .19, b: .07, c1: .3, c2: .6, c3: -.7, c4: -.06 } },
];

/** Independent homogeneous-transform FK; no scalar paper equations reused. */
function matrixForward(p: OpwGeometryParams, t: number[]): Matrix4 {
  return new Matrix4().makeRotationZ(t[0])
    .multiply(new Matrix4().makeTranslation(p.a1, p.b, p.c1))
    .multiply(new Matrix4().makeRotationY(t[1]))
    .multiply(new Matrix4().makeTranslation(0, 0, p.c2))
    .multiply(new Matrix4().makeRotationY(t[2]))
    .multiply(new Matrix4().makeTranslation(p.a2, 0, p.c3))
    .multiply(new Matrix4().makeRotationZ(t[3]))
    .multiply(new Matrix4().makeRotationY(t[4]))
    .multiply(new Matrix4().makeRotationZ(t[5]))
    .multiply(new Matrix4().makeTranslation(0, 0, p.c4));
}

describe('opwForward: public paper FK', () => {
  const irb = robots[0].params;

  it('theta=0 is the extended +Z pose, with x=a1+a2', () => {
    const pose = opwForward(irb, [0, 0, 0, 0, 0, 0]);
    // sin(psi3)=a2/k, cos(psi3)=c3/k. R0e=I, so c4 adds to Z.
    expect(pose.pos[0]).toBeCloseTo(-.035, 14);
    expect(pose.pos[1]).toBe(0);
    expect(pose.pos[2]).toBeCloseTo(2.16, 14);
    expect(pose.quat).toEqual([0, 0, 0, 1]);
  });

  it('IRB geometry home has theta3=pi/2, and x=a1+c3+c4', () => {
    const pose = opwForward(irb, [0, 0, Math.PI / 2, 0, 0, 0]);
    expect(pose.pos[0]).toBeCloseTo(.94, 14);
    expect(pose.pos[2]).toBeCloseTo(1.455, 14);
    expect(pose.quat[1]).toBeCloseTo(Math.SQRT1_2, 14);
    expect(pose.quat[3]).toBeCloseTo(Math.SQRT1_2, 14);
  });

  it('rotates the signed lateral b offset around the base axis', () => {
    const pose = opwForward({ ...irb, b: -.04 }, [Math.PI / 2, 0, 0, 0, 0, 0]);
    expect(pose.pos[0]).toBeCloseTo(.04, 14);
    expect(pose.pos[1]).toBeCloseTo(irb.a1 + irb.a2, 14);
  });

  it('reuses the supplied pose and both output tuples without mutating inputs', () => {
    const out: RobotPose = { pos: [9, 8, 7], quat: [1, 2, 3, 4] };
    const pos = out.pos, quat = out.quat;
    const t = new Float64Array([.2, -.4, .7, -.8, .6, 1.2]);
    const original = [...t], originalParams = { ...irb };
    expect(opwForward(irb, t, out)).toBe(out);
    expect(out.pos).toBe(pos);
    expect(out.quat).toBe(quat);
    expect([...t]).toEqual(original);
    expect(irb).toEqual(originalParams);
    expect(out).toEqual(opwForward(irb, t));
  });

  for (const { name, params } of robots) {
    it(`matches independent matrix FK at 500 deterministic poses for ${name}`, () => {
      let state = 0x2305;
      const random = (): number => {
        state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
        return (state >>> 0) / 0x100000000;
      };
      const pose: RobotPose = { pos: [0, 0, 0], quat: [0, 0, 0, 1] };
      const actual = new Matrix4(), pos = new Vector3(), quat = new Quaternion();
      const scale = new Vector3(1, 1, 1);
      for (let i = 0; i < 500; i++) {
        const theta = Array.from({ length: 6 }, () => (random() * 2 - 1) * Math.PI);
        // Include both spherical-wrist singularities explicitly.
        if (i === 0) theta.fill(0);
        if (i === 1) theta[4] = Math.PI;
        opwForward(params, theta, pose);
        actual.compose(pos.fromArray(pose.pos), quat.fromArray(pose.quat), scale);
        const reference = matrixForward(params, theta);
        const maxError = Math.max(...actual.elements.map((value, k) => Math.abs(value - reference.elements[k])));
        expect(maxError).toBeLessThan(1e-12);
      }
    });
  }
});
