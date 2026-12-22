// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Euler, Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import type { JointChainParams } from '../src/core/engine/rv-ik-solver';
import {
  chainPoseToPieperInput, deriveOpwAdapter, unityFlangeChain, unityFlangePoseToPieperInput, opwForward, pieperAnglesToDrives,
  type OpwAdapter, type OpwGeometryParams,
} from '../src/core/engine/rv-opw-adapter';
import {
  directionToGltfAxis, DriveDirection,
  mirrorPositionRightHandedPieper, mirrorQuaternionRightHandedPieper,
} from '../src/core/engine/rv-coordinate-utils';
import { chainFk, type Quat, type Vec3 } from '../src/core/engine/rv-robot-fk';

interface Axis {
  pos: Vec3;
  direction: DriveDirection;
  rot?: Quat;
}

/** Synthetic authoring data uses the production direction table (component-model 8). */
function buildChain(axes: Axis[]): JointChainParams {
  const chain: JointChainParams = {
    axisHomePos: new Float64Array(18), axisHomeRot: new Float64Array(24),
    axisDir: new Float64Array(18), tcpLocalOffset: [0, 0, 0], tcpLocalRot: [0, 0, 0, 1],
  };
  axes.forEach((axis, i) => {
    chain.axisHomePos.set(axis.pos, i * 3);
    chain.axisHomeRot.set(axis.rot ?? [0, 0, 0, 1], i * 4);
    chain.axisDir.set(directionToGltfAxis(axis.direction).toArray(), i * 3);
  });
  return chain;
}

function irbChain(): JointChainParams {
  return buildChain([
    { pos: [0, 0, 0], direction: DriveDirection.RotationZ },
    { pos: [.1, 0, .615], direction: DriveDirection.RotationY },
    { pos: [0, 0, .705], direction: DriveDirection.RotationY },
    { pos: [0, 0, .135], direction: DriveDirection.RotationX },
    { pos: [.755, 0, 0], direction: DriveDirection.RotationY },
    { pos: [.085, 0, 0], direction: DriveDirection.RotationX },
  ]);
}

function autonoxChain(): JointChainParams {
  const a1Rot = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2).toArray() as Quat;
  return buildChain([
    { pos: [0, 0, 0], direction: DriveDirection.RotationY, rot: a1Rot },
    { pos: [.15, .5, 0], direction: DriveDirection.RotationZ },
    { pos: [0, .4, 0], direction: DriveDirection.RotationZ },
    { pos: [0, .1, 0], direction: DriveDirection.RotationX },
    { pos: [.54, 0, 0], direction: DriveDirection.RotationZ },
    { pos: [.0995, 0, 0], direction: DriveDirection.RotationX },
  ]);
}

function verified(chain: JointChainParams): OpwAdapter {
  const result = deriveOpwAdapter(chain);
  if ('rejected' in result) throw new Error(result.rejected);
  expect(result.verifiedMaxErrMm).toBeLessThan(.01);
  expect(result.verifiedMaxErrDeg).toBeLessThan(.01);
  return result;
}

function expectParams(actual: OpwGeometryParams, expected: OpwGeometryParams): void {
  for (const key of ['a1', 'a2', 'b', 'c1', 'c2', 'c3', 'c4'] as const) {
    expect(actual[key], key).toBeCloseTo(expected[key], 12);
  }
}

function expectPose(pos: ArrayLike<number>, quat: ArrayLike<number>, expectedPos: Vec3, expectedQuat: Quat): void {
  expect(Math.hypot(pos[0] - expectedPos[0], pos[1] - expectedPos[1], pos[2] - expectedPos[2])).toBeLessThan(1e-10);
  const dot = quat[0] * expectedQuat[0] + quat[1] * expectedQuat[1] + quat[2] * expectedQuat[2] + quat[3] * expectedQuat[3];
  const sign = dot < 0 ? -1 : 1;
  expect(Math.hypot(...expectedQuat.map((value, i) => value - sign * quat[i]))).toBeLessThan(1e-10);
}

/** Additional non-Halton probes also exercise the exported conversion helpers. */
function checkPoses(chain: JointChainParams, adapter: OpwAdapter): void {
  for (const drives of [
    [0, 0, 0, 0, 0, 0], [32, -48, 61, -93, 54, 127],
    [-137, 21, -78, 155, -49, -118], [13, 43, -17, 11, 180, -23],
  ]) {
    const theta = drives.map((drive, i) => adapter.sign[i] * (drive - adapter.offsetDeg[i]) * Math.PI / 180);
    const expected = opwForward(adapter.params, theta);
    const tcp = chainFk(chain, drives).tcp;
    const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
    chainPoseToPieperInput(adapter, tcp.pos, tcp.quat, pos, quat);
    mirrorPositionRightHandedPieper(pos);
    mirrorQuaternionRightHandedPieper(quat);
    expectPose(pos, quat, expected.pos, expected.quat);
    const recovered = pieperAnglesToDrives(adapter, theta.map(rad => rad * 180 / Math.PI), new Float64Array(6));
    for (let i = 0; i < 6; i++) expect(recovered[i]).toBeCloseTo(drives[i], 11);
  }
}

describe('deriveOpwAdapter', () => {
  it('maps command values with nonzero RVDrive offsets to the actual node pose', () => {
    const authored = irbChain();
    const root = new Object3D();
    root.position.set(1.2, -.3, .7);
    root.rotation.set(.2, -.4, .3);
    const offsets = [15, -12, 23, 31, -17, 42];
    const directions = [DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationY,
      DriveDirection.RotationX, DriveDirection.RotationY, DriveDirection.RotationX];
    let parent = root;
    const drives = directions.map((Direction, i) => {
      const node = new Object3D();
      node.position.fromArray(authored.axisHomePos, i * 3);
      parent.add(node); parent = node;
      const drive = new RVDrive(node);
      Object.assign(drive, { Direction, Offset: offsets[i], ReverseDirection: i === 1, StartPosition: 7 + i });
      drive.initDrive();
      return drive;
    });
    const tcp = new Object3D();
    tcp.position.set(.12, -.03, .08); tcp.rotation.set(.2, .3, -.4);
    parent.add(tcp);
    root.updateWorldMatrix(true, true);
    const before = JSON.stringify(root.toJSON());
    const chain = chainFromAxisDrives(root, drives, tcp)!;
    expect(JSON.stringify(root.toJSON())).toBe(before);
    const adapter = verified(chain);
    for (const commands of [[0, 0, 0, 0, 0, 0], [32, -48, 61, -93, 54, 127]]) {
      // The forward OPW answer inverts the public adapter angle mapping. Its
      // command output must reproduce the real RVDrive transformations.
      const theta = commands.map((v, i) => adapter.sign[i] * (v - adapter.offsetDeg[i]));
      const solved = pieperAnglesToDrives(adapter, theta, new Float64Array(6));
      drives.forEach((drive, i) => { drive.currentPosition = solved[i]; drive.applyToNode(); });
      root.updateWorldMatrix(true, true);
      const actual = new Matrix4().copy(root.matrixWorld).invert().multiply(tcp.matrixWorld);
      const p = new Vector3(), q = new Quaternion(), s = new Vector3();
      actual.decompose(p, q, s);
      const fk = chainFk(chain, Array.from(solved)).tcp;
      expectPose(p.toArray(), q.toArray(), fk.pos, fk.quat);
      const opw = opwForward(adapter.params, theta.map(v => v * Math.PI / 180));
      const mapped = actual.premultiply(adapter.baseFromChain).multiply(adapter.tcpToOpwFlange);
      mapped.decompose(p, q, s);
      expectPose(p.toArray(), q.toArray(), opw.pos, opw.quat);
    }
  });

  it('verifies an IRB2400-like Z-base chain and measures its signed parameters', () => {
    const chain = irbChain(), adapter = verified(chain);
    expectParams(adapter.params, { a1: .1, a2: -.135, b: 0, c1: .615, c2: .705, c3: .755, c4: .085 });
    expect([...adapter.sign]).toEqual([-1, -1, -1, 1, -1, 1]);
    const home = [0, 0, Math.PI / 2, 0, 0, 0];
    for (let i = 0; i < 6; i++) expect(adapter.offsetDeg[i]).toBeCloseTo(-adapter.sign[i] * home[i] * 180 / Math.PI, 12);
    checkPoses(chain, adapter);
  });

  it('verifies the Autonox-like Y-base chain, including its A1 home rotation', () => {
    const chain = autonoxChain(), adapter = verified(chain);
    expectParams(adapter.params, { a1: .15, a2: -.1, b: 0, c1: .5, c2: .4, c3: .54, c4: .0995 });
    expect([...adapter.sign]).toEqual([-1, 1, 1, 1, 1, 1]);
    expect(adapter.offsetDeg[2]).toBeCloseTo(-90, 12);
    const vertical = new Vector3(0, 1, 0).transformDirection(adapter.baseFromChain);
    expect(vertical.distanceTo(new Vector3(0, 0, 1))).toBeLessThan(1e-12);
    checkPoses(chain, adapter);
  });

  for (const [name, makeChain] of [['IRB', irbChain], ['Autonox', autonoxChain]] as const) {
    it(`handles a translated/rotated ${name} base and a full tool pose (R1 #3)`, () => {
      const chain = makeChain();
      const baseline = verified(chain);
      const rotation = new Quaternion().setFromEuler(new Euler(.4, -.7, 1.1));
      const translation = new Vector3(1.3, -.8, 2.1);
      const rootPos = new Vector3().fromArray(chain.axisHomePos).applyQuaternion(rotation).add(translation);
      const rootRot = rotation.clone().multiply(new Quaternion().fromArray(chain.axisHomeRot));
      chain.axisHomePos.set(rootPos.toArray(), 0);
      chain.axisHomeRot.set(rootRot.toArray(), 0);
      chain.tcpLocalOffset = [.12, -.037, .08];
      chain.tcpLocalRot = new Quaternion().setFromEuler(new Euler(-.3, .6, -.9)).toArray() as Quat;
      const adapter = verified(chain);
      expectParams(adapter.params, baseline.params);
      const basePose = new Matrix4().compose(translation, rotation, new Vector3(1, 1, 1));
      const expectedBase = baseline.baseFromChain.clone().multiply(basePose.clone().invert());
      expect(Math.max(...expectedBase.elements.map((value, i) => Math.abs(value - adapter.baseFromChain.elements[i])))).toBeLessThan(1e-12);
      // Tool^-1 * previous flange correction; no left/right frame mixing.
      const tool = new Matrix4().compose(new Vector3(...chain.tcpLocalOffset), new Quaternion(...chain.tcpLocalRot), new Vector3(1, 1, 1));
      const expectedC = tool.invert().multiply(baseline.tcpToOpwFlange);
      expect(Math.max(...expectedC.elements.map((value, i) => Math.abs(value - adapter.tcpToOpwFlange.elements[i])))).toBeLessThan(1e-12);
      checkPoses(chain, adapter);
    });
  }

  it('derives all five home angles with signed a1/a2/b and nonzero wrist bends', () => {
    const p: OpwGeometryParams = { a1: -.06, a2: -.09, b: -.12, c1: .4, c2: .6, c3: .7, c4: .08 };
    const q = (axis: 'y' | 'z', angle: number): Quat => new Quaternion().setFromAxisAngle(
      axis === 'y' ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1), angle,
    ).toArray() as Quat;
    // Homogeneous OPW links with authored home rotations, not solver outputs.
    const chain = buildChain([
      { pos: [0, 0, 0], direction: DriveDirection.RotationZ, rot: q('z', .3) },
      { pos: [p.a1, p.b, p.c1], direction: DriveDirection.RotationY, rot: q('y', .2) },
      { pos: [0, 0, p.c2], direction: DriveDirection.RotationY, rot: q('y', .8) },
      { pos: [p.a2, 0, p.c3], direction: DriveDirection.RotationZ, rot: q('z', -.4) },
      { pos: [0, 0, 0], direction: DriveDirection.RotationY, rot: q('y', .6) },
      { pos: [0, 0, p.c4], direction: DriveDirection.RotationZ, rot: q('z', .7) },
    ]);
    const adapter = verified(chain);
    expectParams(adapter.params, p);
    expect(adapter.offsetDeg[5]).toBe(0); // theta6_home is the chosen flange-roll gauge.
    checkPoses(chain, adapter);
  });

  it('supports the vertical-arm frame fallback when the wrist lies on A1', () => {
    const chain = buildChain([
      { pos: [0, 0, 0], direction: DriveDirection.RotationZ },
      { pos: [0, 0, .4], direction: DriveDirection.RotationY },
      { pos: [0, 0, .6], direction: DriveDirection.RotationY },
      { pos: [0, 0, .7], direction: DriveDirection.RotationZ },
      { pos: [0, 0, 0], direction: DriveDirection.RotationY },
      { pos: [0, 0, .08], direction: DriveDirection.RotationZ },
    ]);
    const adapter = verified(chain);
    expect(adapter.params.a1).toBeCloseTo(0, 12);
    expect(adapter.params.a2).toBeCloseTo(0, 12);
    checkPoses(chain, adapter);
  });

  it('reflects ReverseDirection in drive signs without changing the measured geometry', () => {
    const chain = autonoxChain(), baseline = verified(chain);
    for (const i of [0, 2, 3, 5]) {
      for (let j = 0; j < 3; j++) chain.axisDir[i * 3 + j] *= -1;
    }
    const adapter = verified(chain);
    expectParams(adapter.params, baseline.params);
    for (let i = 0; i < 6; i++) {
      expect(adapter.sign[i]).toBe([0, 2, 3, 5].includes(i) ? -baseline.sign[i] : baseline.sign[i]);
    }
    checkPoses(chain, adapter);
  });

  it('samples finite joint limits, including a locked joint, without changing the input', () => {
    const chain = irbChain();
    chain.jointLimits = { lower: new Float64Array([-30, -80, -25, -190, 17, -270]), upper: new Float64Array([80, 60, 75, 190, 17, 270]) };
    const original = structuredClone(chain);
    const adapter = verified(chain);
    expect(chain).toEqual(original);
    expect(verified(chain)).toEqual(adapter);
  });

  it('rejects a non-OPW chain whose third axis is tilted by ten degrees', () => {
    const chain = irbChain();
    const rotation = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 18);
    chain.axisDir.set(directionToGltfAxis(DriveDirection.RotationY).applyQuaternion(rotation).toArray(), 6);
    const result = deriveOpwAdapter(chain);
    expect('rejected' in result).toBe(true);
    if ('rejected' in result) expect(result.rejected).toMatch(/parallel/);
  });

  it('reports the measured error when an almost-parallel long arm fails the final FK gate', () => {
    const chain = irbChain();
    // Small enough to pass the coarse axis guard, but its accumulated position
    // error on this long arm exceeds 0.01 mm. Acceptance must use the chain FK.
    for (let i = 0; i < chain.axisHomePos.length; i++) chain.axisHomePos[i] *= 4;
    const tilt = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 8e-6);
    chain.axisDir.set(directionToGltfAxis(DriveDirection.RotationY).applyQuaternion(tilt).toArray(), 6);
    const result = deriveOpwAdapter(chain);
    expect('rejected' in result).toBe(true);
    if ('rejected' in result) {
      expect(result.rejected).toMatch(/FK verification failed/);
      expect(result.measuredMaxErrMm).toBeGreaterThanOrEqual(.01);
    }
  });

  it('rejects a non-spherical wrist', () => {
    const chain = irbChain();
    chain.axisHomePos[17] = .03;
    expect(deriveOpwAdapter(chain)).toMatchObject({ rejected: expect.stringMatching(/spherical wrist/) });
  });

  it('rejects non-finite or malformed data, invalid limits and degenerate upper arms', () => {
    const nonFinite = irbChain(); nonFinite.axisHomePos[4] = NaN;
    const malformed = irbChain(); malformed.axisDir = new Float64Array(15);
    const nonUnit = irbChain(); nonUnit.axisHomeRot[3] = 2;
    const degenerate = irbChain(); degenerate.axisHomePos.fill(0, 6, 9);
    const limits = irbChain(); limits.jointLimits = { lower: new Float64Array(6).fill(10), upper: new Float64Array(6) };
    for (const chain of [nonFinite, malformed, nonUnit, degenerate, limits]) {
      expect(deriveOpwAdapter(chain)).toHaveProperty('rejected');
    }
  });
});

describe('later-routing helpers', () => {
  it('inverts the Unity/ABI tool convention for arbitrary Flange orientations', () => {
    const chain = irbChain();
    chain.tcpLocalOffset = [.4, -.2, .15];
    chain.tcpLocalRot = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI).toArray() as Quat;
    const saved = structuredClone(chain);
    const adapter = verified(chain), tool: Vec3 = [.12, -.03, .07];
    const effective = unityFlangeChain(chain, tool, adapter, null, [])!;
    for (const angles of [[32, -48, 61, -93, 54, 127], [-57, 32, -18, 46, -73, 21]]) {
      const tcp = chainFk(effective, angles).tcp;
      const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
      unityFlangePoseToPieperInput(tcp.pos, tcp.quat, tool, pos, quat);
      mirrorPositionRightHandedPieper(pos); mirrorQuaternionRightHandedPieper(quat);
      const physicalTcp = chainFk(chain, angles).tcp;
      const expected = new Matrix4().compose(new Vector3(...physicalTcp.pos), new Quaternion(...physicalTcp.quat), new Vector3(1, 1, 1))
        .premultiply(adapter.baseFromChain).multiply(adapter.tcpToOpwFlange);
      expectPose(pos, quat, new Vector3().setFromMatrixPosition(expected).toArray() as Vec3,
        new Quaternion().setFromRotationMatrix(expected).toArray() as Quat);
    }
    // The physical TcpNode chain remains the same object/data and mapping.
    checkPoses(chain, adapter);
    expect(chain).toEqual(saved);
  });

  it('uses the exact core ABI mirrors, and each conversion is its own inverse', () => {
    const pos: Vec3 = [1, 2, 3], quat: Quat = [.1, .2, .3, .4];
    mirrorPositionRightHandedPieper(pos); mirrorQuaternionRightHandedPieper(quat);
    expect(pos).toEqual([1, -2, 3]);
    expect(quat).toEqual([.1, -.2, .3, .4]);
    mirrorPositionRightHandedPieper(pos); mirrorQuaternionRightHandedPieper(quat);
    expect(pos).toEqual([1, 2, 3]);
    expect(quat).toEqual([.1, .2, .3, .4]);
  });

  it('applies B*Tchain*C before the ABI conversion, supports aliased outputs', () => {
    const chain = autonoxChain();
    chain.tcpLocalOffset = [.1, .02, -.03];
    chain.tcpLocalRot = new Quaternion().setFromEuler(new Euler(.2, -.5, .7)).toArray() as Quat;
    const adapter = verified(chain);
    const tcp = chainFk(chain, [21, -35, 47, 62, -58, 71]).tcp;
    const before = structuredClone(tcp);
    const matrix = new Matrix4().compose(new Vector3(...tcp.pos), new Quaternion(...tcp.quat), new Vector3(1, 1, 1));
    matrix.premultiply(adapter.baseFromChain).multiply(adapter.tcpToOpwFlange);
    const expectedPos = new Vector3().setFromMatrixPosition(matrix);
    const expectedQuat = new Quaternion().setFromRotationMatrix(matrix);
    const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
    chainPoseToPieperInput(adapter, tcp.pos, tcp.quat, pos, quat);
    expect(tcp).toEqual(before);
    expectPose(pos, quat, [expectedPos.x, -expectedPos.y, expectedPos.z], [expectedQuat.x, -expectedQuat.y, expectedQuat.z, expectedQuat.w]);
    chainPoseToPieperInput(adapter, tcp.pos, tcp.quat, tcp.pos, tcp.quat);
    expectPose(tcp.pos, tcp.quat, pos, quat);
  });

  it('maps degrees to drives in place and preserves large angle representations', () => {
    const adapter = verified(irbChain());
    const angles = [720, -540, 307, -901, 35, 1080];
    const expected = angles.map((theta, i) => theta * adapter.sign[i] + adapter.offsetDeg[i]);
    expect(pieperAnglesToDrives(adapter, angles, angles)).toBe(angles);
    expect(angles).toEqual(expected);
  });
});
