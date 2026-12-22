// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { ikSolverRegistry, solveFrameFor, solvePieperForRobot, type JointChainParams, type OpwParams } from '../src/core/engine/rv-ik-solver';
import { chainPoseToPieperInput, deriveOpwAdapter, type OpwAdapter } from '../src/core/engine/rv-opw-adapter';
import { chainFk, createChainFkResult, orientationErrorDeg, positionErrorMm, type Quat, type Vec3 } from '../src/core/engine/rv-robot-fk';
import { directionToGltfAxis, DriveDirection, mirrorPositionGltfUnity, mirrorQuaternionGltfUnity } from '../src/core/engine/rv-coordinate-utils';
import { linSolveStep } from '../src/core/engine/rv-ik-path';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';

afterEach(() => ikSolverRegistry.register(null));

function rig(adapterEnabled: boolean) {
  const chain: JointChainParams = {
    axisHomePos: new Float64Array([0, 0, 0, .1, 0, .615, 0, 0, .705, 0, 0, .135, .755, 0, 0, .085, 0, 0]),
    axisHomeRot: new Float64Array(24), axisDir: new Float64Array(18),
    tcpLocalOffset: [.12, -.03, .07],
    tcpLocalRot: new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), .3).toArray() as Quat,
  };
  const dirs = [DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationY,
    DriveDirection.RotationX, DriveDirection.RotationY, DriveDirection.RotationX];
  for (let i = 0; i < 6; i++) {
    chain.axisHomeRot[i * 4 + 3] = 1;
    chain.axisDir.set(directionToGltfAxis(dirs[i]).toArray(), i * 3);
  }
  const derived = deriveOpwAdapter(chain);
  if ('rejected' in derived) throw new Error(derived.rejected);
  const adapter = derived;
  const params: OpwParams = { ...adapter.params, toolOffset: [.12, -.03, .07], elbowInUnityX: true };
  if (!adapterEnabled) {
    // A real rejection, not only an absent cache: A3 no longer parallels A2.
    chain.axisDir[6] = .1; chain.axisDir[7] = -Math.sqrt(.99);
    expect(deriveOpwAdapter(chain)).toHaveProperty('rejected');
  }
  const robot = {
    WristType: 'Spherical', TcpOrientationSource: 'TcpNode', getJointChain: () => chain,
    getPieperJointChain: () => chain, getOpwAdapter: () => adapterEnabled ? adapter : null,
    getOpwParams: () => params, getAxisDrives: () => [], hasToolTcp: () => false,
  } as unknown as RVRobotIK;
  return { robot, chain, adapter, params };
}

const good = [32, -48, 61, -93, 54, 127];
const bad = [32, -40, 61, -93, 54, 127];
function coreAngles(adapter: OpwAdapter | null, drives: number[]): number[] {
  return drives.map((d, i) => adapter ? adapter.sign[i] * (d - adapter.offsetDeg[i]) : d);
}

describe('Pieper R3-2: no unchecked slot reaches selection', () => {
  it('converts legacy physical angles to drive values before the FK guard', () => {
    const { robot, chain } = rig(false);
    const offsets = [15, -12, 23, 31, -17, 42];
    robot.getAxisDrives = () => offsets.map(Offset => ({ Offset })) as ReturnType<RVRobotIK['getAxisDrives']>;
    const tcp = chainFk(chain, good).tcp;
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
      solvePieper: () => [{ reachable: true, angles: good.map((v, i) => v + offsets[i]) }],
    });
    const result = solvePieperForRobot(robot, tcp.pos, tcp.quat)!;
    expect(result[0].reachable).toBe(true);
    expect(result[0].angles).toEqual(good);
  });

  for (const adapted of [true, false]) {
    it(`rejects the preferred false reachable slot, adapter=${adapted}`, () => {
      const { robot, chain, adapter } = rig(adapted);
      const tcp = chainFk(chain, good).tcp;
      expect(positionErrorMm(chainFk(chain, bad).tcp.pos, tcp.pos)).toBeGreaterThan(100);
      ikSolverRegistry.register({
        tier: 'free', maxRobots: 1, canBlend: false,
        solvePieper: () => [
          { reachable: true, angles: coreAngles(adapted ? adapter : null, bad) },
          { reachable: true, angles: coreAngles(adapted ? adapter : null, good) },
          { reachable: true, angles: [NaN, 0, 0, 0, 0, 0] },
          { reachable: true, angles: [] },
        ],
      });
      const solutions = solvePieperForRobot(robot, tcp.pos, tcp.quat)!;
      expect(solutions.map(s => s.reachable)).toEqual([false, true, false, false]);
      // The reference would prefer the corrupt slot if the guard were absent.
      expect(ikSolverRegistry.selectClosest(solutions, bad)).toEqual(good);
    });

    it(`rejects an orientation-only error, adapter=${adapted}`, () => {
      const { robot, chain, adapter } = rig(adapted);
      const tcp = chainFk(chain, good).tcp;
      const targetQuat = new Quaternion(...tcp.quat).multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), .1)).toArray() as Quat;
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
        solvePieper: () => [{ reachable: true, angles: coreAngles(adapted ? adapter : null, good) }],
      });
      expect(solvePieperForRobot(robot, tcp.pos, targetQuat)![0].reachable).toBe(false);
    });
  }

  for (const adapted of [true, false]) {
    it.each([.05, .2])(`checks a %s mm residual at the singularity tolerance, adapter=${adapted}`, errorMm => {
      const { robot, chain, adapter } = rig(adapted);
      const tcp = chainFk(chain, good).tcp;
      const target: Vec3 = [tcp.pos[0] + errorMm / 1000, tcp.pos[1], tcp.pos[2]];
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
        solvePieper: () => [{ reachable: true, angles: coreAngles(adapted ? adapter : null, good) }],
      });
      expect(solvePieperForRobot(robot, target, tcp.quat)![0].reachable).toBe(errorMm < .1);
    });

    it.each([.05, .2])(`checks a %s deg orientation residual, adapter=${adapted}`, errorDeg => {
      const { robot, chain, adapter } = rig(adapted);
      const tcp = chainFk(chain, good).tcp;
      const target = new Quaternion(...tcp.quat).multiply(new Quaternion()
        .setFromAxisAngle(new Vector3(1, 0, 0), errorDeg * Math.PI / 180)).toArray() as Quat;
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
        solvePieper: () => [{ reachable: true, angles: coreAngles(adapted ? adapter : null, good) }],
      });
      expect(solvePieperForRobot(robot, tcp.pos, target)![0].reachable).toBe(errorDeg < .1);
    });
  }

  it('keeps legacy LIN input in chain coordinates until the helper mirrors both pose halves', () => {
    const { robot, chain, params } = rig(false);
    const tcp = chainFk(chain, good).tcp;
    const expectedP: Vec3 = [...tcp.pos], expectedQ: Quat = [...tcp.quat];
    mirrorPositionGltfUnity(expectedP); mirrorQuaternionGltfUnity(expectedQ);
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
      solvePieper(p, pos, quat) {
        expect(p).toBe(params); expect(pos).toEqual(expectedP); expect(quat).toEqual(expectedQ);
        return [{ reachable: true, angles: [...good] }];
      },
    });
    expect(solveFrameFor('Spherical', chain)).toBe('chain');
    expect(linSolveStep(robot, tcp.pos, tcp.quat, good, new Float64Array(6), {})).toEqual(good);
  });

  it('passes measured geometry directly with zero tool offset', () => {
    const { robot, chain, adapter } = rig(true);
    const tcp = chainFk(chain, good).tcp;
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
      solvePieper(params, pos, quat) {
        expect(params).toBe(adapter.params);
        expect(params.elbowInUnityX).toBe(false); expect(params.toolOffset).toEqual([0, 0, 0]);
        const p: Vec3 = [0, 0, 0], q: Quat = [0, 0, 0, 1];
        chainPoseToPieperInput(adapter, tcp.pos, tcp.quat, p, q);
        expect(pos).toEqual(p); expect(quat).toEqual(q);
        return [{ reachable: true, angles: coreAngles(adapter, good) }];
      },
    });
    expect(solvePieperForRobot(robot, tcp.pos, tcp.quat)![0].reachable).toBe(true);
  });

  it('refuses solving without a reference chain', () => {
    const { robot } = rig(false);
    robot.getJointChain = () => null;
    robot.getPieperJointChain = () => null;
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false,
      solvePieper() { throw new Error('No unguardable solution may be requested'); },
    });
    expect(solvePieperForRobot(robot, [0, 0, 0], [0, 0, 0, 1])).toBeNull();
  });

  it('the reusable FK output matches independent matrix composition across poses', () => {
    const { chain } = rig(true), out = createChainFkResult();
    for (const angles of [good, bad, [0, 0, 0, 0, 0, 0]]) {
      const matrix = new Matrix4(), home = new Matrix4(), rotation = new Matrix4();
      for (let i = 0; i < 6; i++) {
        home.compose(new Vector3().fromArray(chain.axisHomePos, i * 3),
          new Quaternion().fromArray(chain.axisHomeRot, i * 4), new Vector3(1, 1, 1));
        rotation.makeRotationAxis(new Vector3().fromArray(chain.axisDir, i * 3), angles[i] * Math.PI / 180);
        matrix.multiply(home).multiply(rotation);
      }
      home.compose(new Vector3(...chain.tcpLocalOffset), new Quaternion(...chain.tcpLocalRot), new Vector3(1, 1, 1));
      matrix.multiply(home);
      expect(chainFk(chain, angles, out)).toBe(out);
      expect(positionErrorMm(out.tcp.pos, new Vector3().setFromMatrixPosition(matrix).toArray() as Vec3)).toBeLessThan(1e-8);
      expect(orientationErrorDeg(out.tcp.quat, new Quaternion().setFromRotationMatrix(matrix).toArray() as Quat)).toBeLessThan(.00001);
    }
  });
});
