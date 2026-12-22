// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { logicalParentOf } from '../src/core/engine/rv-kinematic-logical-parents';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import {
  buildRobotIkRigFields, chainFromDerivation, chainGeometry, deriveSerialAxisChain,
  estimateOpwFromChain, isScaraChain, measureWristType,
} from '../src/core/engine/rv-robot-rig';
import { chainFk, orientationErrorDeg, type Quat, type Vec3 } from '../src/core/engine/rv-robot-fk';
import { ikSolverRegistry, isSerialChain, solveChainForRobot, type IKSolverProvider, type SerialChainParams } from '../src/core/engine/rv-ik-solver';
import { closestSolutionIndex, reachableSolutions, solutionDistanceSq, solutionsWithinLimits } from '../src/core/engine/rv-ik-solution-utils';
import { applyAnglesToDrives, solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { linAvailable, linMaxJump, linSolveStep } from '../src/core/engine/rv-ik-path';
import { ikPathToProgram } from '../src/core/robot-program/rv-ik-path-to-program';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { singularity, singularValues6 } from '../src/plugins/mcp-bridge/rv-mcp-robot-check';
import type { RVViewer } from '../src/core/rv-viewer';
import { newRobotProgram } from '../src/core/robot-program/rv-robot-program';
import { SewSrlPrgPostProcessor } from '../src/core/robot-program/vendors/rv-sew-srlprg';

function fixture(sequence = 'RRPR', scale = 1) {
  const scene = new Object3D(), root = new Object3D();
  root.name = 'Scara'; root.scale.setScalar(scale);
  root.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), .37);
  root.position.set(1.2, -.3, .4); scene.add(root);
  setNodeId(root, 'scara');
  const drives: RVDrive[] = [];
  let parent = root;
  for (const [i, kind] of [...sequence].entries()) {
    const node = new Object3D(); node.name = `A${i + 1}`; setNodeId(node, `axis-${i}`);
    node.position.set(i ? .2 / scale : 0, i ? .03 / scale : 0, 0); parent.add(node);
    const drive = new RVDrive(node);
    drive.Direction = kind === 'R' ? DriveDirection.RotationY : DriveDirection.LinearY;
    drive.UseLimits = true; drive.LowerLimit = kind === 'R' ? -180 : -500; drive.UpperLimit = kind === 'R' ? 180 : 500;
    drive.initDrive(); drives.push(drive); parent = node;
  }
  const tcp = new Object3D(); tcp.name = 'TCP'; setNodeId(tcp, 'tcp'); tcp.position.set(.1 / scale, 0, 0); parent.add(tcp);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  drives.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
  root.userData.realvirtual = { ...root.userData.realvirtual, RobotIK: { Axis: drives.map((_, i) => ({ type: 'ComponentReference', componentType: 'Drive', address: `#axis-${i}` })), TCP: { address: '#tcp' } } };
  const robot = new RVRobotIK(root);
  robot.init({ registry, root, expectSceneReady: true } as ComponentContext);
  registry.register('RobotIK', NodeRegistry.computeNodePath(root), robot);
  return { scene, root, drives, tcp, registry, robot };
}
function serial(f: ReturnType<typeof fixture>): SerialChainParams {
  const chain = f.robot.getJointChain(); expect(isSerialChain(chain)).toBe(true); return chain as SerialChainParams;
}
function worldPose(f: ReturnType<typeof fixture>, values: number[]): Matrix4 {
  const pose = chainFk(serial(f), values).tcp;
  return new Matrix4().compose(new Vector3(...pose.pos), new Quaternion(...pose.quat), new Vector3(1, 1, 1)).premultiply(f.root.matrixWorld);
}
function provider(angles = [0, 0, 0, 0]): IKSolverProvider {
  return { tier: 'free', maxRobots: 1, canBlend: false, solvePieper: vi.fn(() => []),
    solveChain: vi.fn(() => [{ angles: [...angles], reachable: true }]) };
}
afterEach(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });

describe('plan-2306 logical SCARA chain', () => {
  it('refuses a sheared SCARA mount with the same named frame diagnosis as RobotIK', () => {
    const f = fixture();
    const mount = new Object3D(); mount.name = 'NonRigidMount';
    mount.matrixAutoUpdate = false;
    mount.matrix.copy(new Matrix4().makeScale(2, 1, 1).multiply(new Matrix4().makeRotationZ(Math.PI / 4)));
    f.root.add(mount); mount.add(f.drives[0].node);
    f.scene.updateMatrixWorld(true);
    try {
      const d = deriveSerialAxisChain(f.root, f.drives);
      expect(d.failure).toBe('Robot chain frame at "NonRigidMount" is not rigid: sheared.');
      expect(chainFromDerivation(f.root, d)).toBeNull();
    } finally { f.robot.dispose(); f.registry.clear(); }
  });

  for (const sequence of ['RRPR', 'RRRP', 'PRRR']) it(`derives ${sequence}, including leading and trailing P axes`, () => {
    const f = fixture(sequence), d = deriveSerialAxisChain(f.root, [...f.drives].reverse());
    expect(d.failure).toBeNull(); expect(d.axes).toEqual(f.drives); expect(d.tcp).toBe(f.tcp);
    const chain = chainFromDerivation(f.root, d) as SerialChainParams;
    expect(chain.axisCount).toBe(4); expect([...chain.axisKind]).toEqual([...sequence].map(k => k === 'P' ? 1 : 0));
    expect(chain.linearChainUnitsPerMm[sequence.indexOf('P')]).toBeCloseTo(.001, 12);
    const fields = buildRobotIkRigFields(f.registry, d); expect('error' in fields).toBe(false);
    if ('error' in fields) throw Error(fields.error);
    expect(fields.Axis).toHaveLength(4); expect(fields.a1).toBeUndefined(); expect(fields.WristType).toBeUndefined();
  });
  it('uses stored logical parents for flat authoring nodes without moving them', () => {
    const f = fixture('PRRR');
    for (let i = f.drives.length - 1; i >= 0; i--) {
      const node = f.drives[i].node;
      node.userData.realvirtual = { Kinematic: { KinematicParentEnable: true, Parent: { address: i ? `#axis-${i - 1}` : '#scara' } } };
      f.root.attach(node);
    }
    f.tcp.userData.realvirtual = { Kinematic: { KinematicParentEnable: true, Parent: { address: '#axis-3' } } }; f.root.attach(f.tcp);
    const before = JSON.stringify(f.root.toJSON());
    const d = deriveSerialAxisChain(f.root, f.drives, logicalParentOf(f.root, { registry: f.registry }));
    expect(d.failure).toBeNull(); expect(d.axes).toEqual(f.drives); expect(d.tcp).toBe(f.tcp);
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
  });
  it('ignores fingers under the TCP and drives in side branches', () => {
    const f = fixture();
    const fingers = [f.tcp, f.drives[1].node].map((parent, i) => {
      const node = new Object3D(); node.name = `Finger${i}`; parent.add(node);
      const drive = new RVDrive(node); drive.Direction = DriveDirection.LinearX; drive.initDrive(); return drive;
    });
    const d = deriveSerialAxisChain(f.root, [...f.drives, ...fingers]);
    expect(d.failure).toBeNull(); expect(d.axes).toEqual(f.drives);
  });
  it('without a TCP includes leading P and stops at the last rotary axis', () => {
    const f = fixture('PRRR'); f.tcp.removeFromParent();
    const node = new Object3D(); f.drives[3].node.add(node);
    const finger = new RVDrive(node); finger.Direction = DriveDirection.LinearY; finger.initDrive();
    const d = deriveSerialAxisChain(f.root, [...f.drives, finger]);
    expect(d.failure).toBeNull(); expect(d.axes).toEqual(f.drives); expect(d.tcp).toBeNull();
  });
  for (const sequence of ['RRRPPP']) it(`refuses unsupported ${sequence}`, () => {
    const f = fixture(sequence);
    expect(deriveSerialAxisChain(f.root, f.drives).failure).toBe(`kinematics not supported yet: ${[...sequence].join(',')}`);
    expect(f.robot.getJointChain()).toBeNull();
  });
  it('routes an almost parallel chain through the general serial solver', () => {
    const f = fixture();
    f.drives[1].node.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), .01 * Math.PI / 180);
    f.drives[1].initDrive();
    expect(deriveSerialAxisChain(f.root, f.drives).failure).toBeNull();
    expect(isScaraChain(serial(f))).toBe(false);
  });
  it('keeps nonparallel R or P axes out of the SCARA orientation rule', () => {
    for (const index of [1, 2]) {
      const f = fixture(); f.drives[index].Direction = index === 2 ? DriveDirection.LinearX : DriveDirection.RotationX; f.drives[index].initDrive();
      expect(deriveSerialAxisChain(f.root, f.drives).failure).toBeNull();
      expect(isScaraChain(serial(f))).toBe(false);
    }
  });
});

describe('general serial rigs', () => {
  it.each(['PPP', 'RRRR', 'RPRR', 'RRRPR', 'PPPRR', 'RRRRRRR', 'PRRRRRR'])('derives and routes %s without a 6R wrist', sequence => {
    const f = fixture(sequence), chain = serial(f);
    expect(chain.axisCount).toBe(sequence.length);
    expect([...chain.axisKind]).toEqual([...sequence].map(k => k === 'P' ? 1 : 0));
    expect(isScaraChain(chain)).toBe(false);
    const home = Array(sequence.length).fill(0);
    const p = provider(home);
    ikSolverRegistry.register(p);
    expect(linAvailable(f.robot, sequence.length)).toBe(true);
    expect(solveRobotToWorldPose(f.robot, worldPose(f, home), home).reachable).toBe(true);
    expect(p.solvePieper).not.toHaveBeenCalled();

    const d = deriveSerialAxisChain(f.root, [...f.drives].reverse());
    expect(d.failure).toBeNull();
    const derived = chainFromDerivation(f.root, d);
    if (!isSerialChain(derived)) throw Error('Missing derived chain');
    const wrist = measureWristType(chainGeometry(derived)), estimate = estimateOpwFromChain(derived);
    expect(wrist).toBeNull();
    expect(estimate).toBeNull();
    const fields = buildRobotIkRigFields(f.registry, d, estimate, wrist);
    if ('error' in fields) throw Error(fields.error);
    expect(fields.Axis).toHaveLength(sequence.length);
    expect(fields.TCP).toEqual({ address: '#tcp' });
    expect(fields.ToolOffsetConvention).toBe('tcp-local');
    for (const name of ['WristType', 'ElbowInUnityX', 'a1', 'a2', 'b', 'c1', 'c2', 'c3', 'c4', 'ToolOffset']) {
      expect(fields).not.toHaveProperty(name);
    }
  });

  it('derives a Cartesian rig without an explicit TCP up to the last slide', () => {
    const f = fixture('PPP');
    f.tcp.removeFromParent();
    const d = deriveSerialAxisChain(f.root, [...f.drives].reverse());
    expect(d.failure).toBeNull();
    expect(d.axes).toEqual(f.drives);
    expect(d.tcp).toBeNull();
  });

  it('lets FK decide the orientation of a mixed chain with two rotary axes', () => {
    const f = fixture('PPPRR'), values = [120, -80, 65, 20, 35];
    f.drives[1].Direction = DriveDirection.LinearX;
    f.drives[2].Direction = DriveDirection.LinearZ;
    f.drives[4].Direction = DriveDirection.RotationZ;
    f.tcp.position.set(0, 0, 0); // A wrong final rotation must fail on orientation alone.
    f.drives.forEach(d => d.initDrive());
    const target = worldPose(f, values);
    ikSolverRegistry.register(provider(values));
    expect(solveRobotToWorldPose(f.robot, target, null).reachable).toBe(true);
    ikSolverRegistry.register(provider([120, -80, 65, 20, 0]));
    expect(solveRobotToWorldPose(f.robot, target, null).reachable).toBe(false);
  });

  it('does not count the seventh joint as a zero task singular value', () => {
    const jac = Array.from({ length: 6 }, (_, row) => Array.from({ length: 7 }, (_, col) => row === col ? 1 : 0));
    expect(singularValues6(jac)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('allows free TCP twist but reports tilted Cartesian targets as unreachable', () => {
    const f = fixture('PPP'), zero = [0, 0, 0], p = provider(zero);
    ikSolverRegistry.register(p);
    const home = worldPose(f, zero);
    const twist = home.clone().multiply(new Matrix4().makeRotationZ(Math.PI / 6));
    const tilt = home.clone().multiply(new Matrix4().makeRotationX(Math.PI / 18));
    expect(solveRobotToWorldPose(f.robot, twist, zero).reachable).toBe(true);
    const result = solveRobotToWorldPose(f.robot, tilt, zero);
    expect(result.reachable).toBe(false);
    expect(result.refusalCode).toBe('orientation-not-controllable');
    expect(p.solveChain).toHaveBeenCalledTimes(1);
  });
});

describe('physical mm and public prismatic FK', () => {
  it.each(['RRPR', 'RRRP', 'PRRR'])('%s: offsets stay in drive command units, including after scaling', sequence => {
    const f = fixture(sequence, .001);
    f.drives.forEach((drive, i) => { drive.Offset = [15, -12, 23, 31][i]; });
    const chain = serial(f), p = sequence.indexOf('P');
    expect(f.robot.getOpwAdapter()).toBeNull();
    expect(f.robot.getPieperJointChain()).toBeNull();
    const values = [23, -31, 45, 17]; values[p] = 125;
    for (const scale of [.001, .002, .0005]) {
      f.root.scale.setScalar(scale); f.scene.updateMatrixWorld(true);
      expect(serial(f)).toBe(chain);
      for (const commands of [[0, 0, 0, 0], values]) {
        const expected = chainFk(chain, commands).tcp;
        expect(applyAnglesToDrives(f.robot, commands)).toBe(true);
        const world = new Vector3(...expected.pos).applyMatrix4(f.root.matrixWorld);
        expect(f.tcp.getWorldPosition(new Vector3()).distanceTo(world) * 1000).toBeLessThan(1e-8);
        const wantedQ = f.root.getWorldQuaternion(new Quaternion()).multiply(new Quaternion(...expected.quat));
        expect(f.tcp.getWorldQuaternion(new Quaternion()).angleTo(wantedQ) * 180 / Math.PI).toBeLessThan(1e-5);
      }
    }
  });
  for (const sequence of ['RRPR', 'RRRP', 'PRRR']) for (const scale of [1, .001]) it(`${sequence}, rotated base at scale ${scale}: FK matches real drives`, () => {
    const f = fixture(sequence, scale), chain = serial(f), p = sequence.indexOf('P');
    const values = [23, -31, 45, 17]; values[p] = 125;
    const expected = chainFk(chain, values).tcp;
    expect(applyAnglesToDrives(f.robot, values)).toBe(true);
    const actual = f.tcp.getWorldPosition(new Vector3());
    const world = new Vector3(...expected.pos).applyMatrix4(f.root.matrixWorld);
    expect(actual.distanceTo(world) * 1000).toBeLessThan(1e-8);
    const actualQ = f.tcp.getWorldQuaternion(new Quaternion());
    const wantedQ = f.root.getWorldQuaternion(new Quaternion()).multiply(new Quaternion(...expected.quat));
    expect(actualQ.angleTo(wantedQ) * 180 / Math.PI).toBeLessThan(1e-5);
    expect(chainFk(chain, values).frames).toHaveLength(4);
  });
  it('refreshes the P factor after ancestor scale changes without invalidating cached home geometry', () => {
    const f = fixture('RRPR', .001), chain = serial(f);
    expect(chain.linearChainUnitsPerMm[2]).toBeCloseTo(1, 12);
    for (const scale of [.002, .0005]) {
      f.root.scale.setScalar(scale); f.scene.updateMatrixWorld(true);
      expect(serial(f)).toBe(chain); expect(chain.linearChainUnitsPerMm[2]).toBeCloseTo(.001 / scale, 12);
      const expected = chainFk(chain, [10, -25, 130, 20]).tcp;
      expect(applyAnglesToDrives(f.robot, [10, -25, 130, 20])).toBe(true);
      expect(f.tcp.getWorldPosition(new Vector3()).distanceTo(new Vector3(...expected.pos).applyMatrix4(f.root.matrixWorld)) * 1000).toBeLessThan(1e-8);
    }
  });
});

describe('axis-aware solutions and routing guards', () => {
  it('keeps P solutions 360 mm apart and selects with 1 degree = 1 mm', () => {
    const f = fixture(), kinds = serial(f).axisKind;
    const slots = [{ angles: [0, 0, 0, 0], reachable: true }, { angles: [360, 0, 360, 0], reachable: true }];
    expect(reachableSolutions(slots, kinds)).toHaveLength(2);
    expect(reachableSolutions([{ ...slots[0] }, { angles: [360, 0, 0, 0], reachable: true }], kinds)).toHaveLength(1);
    expect(solutionDistanceSq(slots[0].angles, slots[1].angles, kinds)).toBe(360 ** 2);
    expect(closestSolutionIndex(slots.map(s => s.angles), [0, 0, 359, 0], f.drives)).toBe(1);
    expect(ikSolverRegistry.selectClosest(slots, [0, 0, 359, 0], f.drives)).toEqual([0, 0, 360, 0]);
    expect(ikSolverRegistry.selectClosest(slots, [0, 0, 359, 0], undefined, kinds)).toEqual([360, 0, 360, 0]);
    expect(linMaxJump(slots[0].angles, slots[1].angles, f.drives)).toBe(360);
    f.drives[2].UpperLimit = 100;
    expect(solutionsWithinLimits([[0, 0, 360, 0]], f.drives).kept).toHaveLength(0);
  });
  it('preserves the periodic six-R metric exactly', () => {
    expect(solutionDistanceSq([179, -179, 360, 0, -720, 22], [-179, 179, 0, 0, 0, 20])).toBe(12);
  });
  it('accepts finite N-axis replay, including an explicit zero pose, and rejects wrong counts', () => {
    const t = new RVIKTarget(new Object3D()); t.AxisPos = [0, 0, 0, 0];
    expect(t.hasReplayAngles(4)).toBe(true); expect(t.hasReplayAngles(6)).toBe(false);
    t.AxisPos[2] = NaN; expect(t.hasReplayAngles(4)).toBe(false);
  });
  it('has a null registry fallback for absent or older providers', () => {
    const f = fixture(), chain = serial(f), pos: Vec3 = [0, 0, 0], q: Quat = [0, 0, 0, 1];
    expect(ikSolverRegistry.solveChain(chain, pos, q)).toBeNull();
    const p = provider(); delete p.solveChain; ikSolverRegistry.register(p);
    expect(ikSolverRegistry.canSolveChain).toBe(false); expect(ikSolverRegistry.solveChain(chain, pos, q)).toBeNull();
    expect(solveRobotToWorldPose(f.robot, worldPose(f, [0, 0, 0, 0]), null).refusal).toContain('unavailable');
  });
  it('routes free-tier SCARA via solveChain, including LIN, and enforces the one-robot budget', () => {
    const f = fixture(), p = provider(); ikSolverRegistry.register(p);
    const home = worldPose(f, [0, 0, 0, 0]);
    const result = solveRobotToWorldPose(f.robot, home, [0, 0, 0, 0]);
    expect(result.reachable).toBe(true); expect(result.solver).toBe('chain'); expect(result.angles).toHaveLength(4);
    expect(p.solvePieper).not.toHaveBeenCalled(); expect(linAvailable(f.robot, 4)).toBe(true);
    const pose = chainFk(serial(f), [0, 0, 0, 0]).tcp;
    expect(linSolveStep(f.robot, pose.pos, pose.quat, [0, 0, 0, 0], new Float64Array(4), {})).toEqual([0, 0, 0, 0]);
    const second = fixture();
    expect(solveRobotToWorldPose(second.robot, worldPose(second, [0, 0, 0, 0]), null).refusal).toContain('budget');
  });
  it('FK-guards dishonest position/yaw answers and reports uncontrollable tilt', () => {
    const f = fixture(), p = provider(); ikSolverRegistry.register(p);
    const chain = serial(f), home = chainFk(chain, [0, 0, 0, 0]).tcp;
    expect(solveChainForRobot(f.robot, [home.pos[0] + .001, home.pos[1], home.pos[2]], home.quat)![0].reachable).toBe(false);
    const yaw = chainFk(chain, [0, 0, 0, 1]).tcp;
    expect(solveChainForRobot(f.robot, yaw.pos, yaw.quat)![0].reachable).toBe(false);
    const tilt = worldPose(f, [0, 0, 0, 0]).multiply(new Matrix4().makeRotationX(.1));
    const refused = solveRobotToWorldPose(f.robot, tilt, null);
    expect(refused.refusal).toBe('orientation not controllable'); expect(refused.refusalCode).toBe('orientation-not-controllable');
  });
  it('measures the FK guard in physical mm in a scaled base', () => {
    const f = fixture('RRPR', .001); ikSolverRegistry.register(provider());
    const home = chainFk(serial(f), [0, 0, 0, 0]).tcp;
    expect(solveChainForRobot(f.robot, [home.pos[0] + .05, home.pos[1], home.pos[2]], home.quat)![0].reachable).toBe(true);
    expect(solveChainForRobot(f.robot, [home.pos[0] + .15, home.pos[1], home.pos[2]], home.quat)![0].reachable).toBe(false);
  });
  it('recomputes the chain factor before solving after a scale edit', () => {
    const f = fixture('RRPR', .001), values = [10, -25, 130, 20], p = provider(values); ikSolverRegistry.register(p);
    for (const scale of [.001, .002]) {
      f.root.scale.setScalar(scale); f.scene.updateMatrixWorld(true);
      const result = solveRobotToWorldPose(f.robot, worldPose(f, values), values);
      expect(result.reachable).toBe(true); expect(applyAnglesToDrives(f.robot, result.angles!)).toBe(true);
      const expected = worldPose(f, values);
      expect(f.tcp.getWorldPosition(new Vector3()).distanceTo(new Vector3().setFromMatrixPosition(expected)) * 1000).toBeLessThan(1e-8);
    }
  });
  it('replays stored four-axis PTP poses without a provider or with an older provider', () => {
    for (const available of [false, true]) {
      const f = fixture();
      if (available) { const p = provider(); delete p.solveChain; ikSolverRegistry.register(p); }
      const pathNode = new Object3D(); pathNode.name = 'Path'; setNodeId(pathNode, 'path'); f.root.add(pathNode);
      const targetNode = new Object3D(); targetNode.name = 'Target'; setNodeId(targetNode, 'target'); pathNode.add(targetNode);
      const values = [15, -25, 125, 40];
      targetNode.userData.realvirtual.IKTarget = { AxisPos: values };
      const target = new RVIKTarget(targetNode); target.AxisPos = values;
      f.registry.registerNode(NodeRegistry.computeNodePath(pathNode), pathNode);
      f.registry.registerNode(NodeRegistry.computeNodePath(targetNode), targetNode);
      f.registry.register('IKTarget', NodeRegistry.computeNodePath(targetNode), target);
      f.registry.registerSubtreeIds(pathNode);
      pathNode.userData.realvirtual.IKPath = {
        RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: f.registry.getAddressForNode(f.root)! },
        Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: f.registry.getAddressForNode(targetNode)! }],
      };
      const path = new RVIKPath(pathNode);
      path.init({ registry: f.registry, root: f.root, signalStore: new SignalStore() } as ComponentContext);
      expect(path.robot).toBe(f.robot);
      expect(path.targets[0]).toBe(target);
      path.startPath();
      for (let i = 0; i < 1000 && path.PathIsActive; i++) { path.fixedUpdate(.02); f.drives.forEach(d => d.update(.02)); }
      expect(path.PathIsActive).toBe(false);
      f.drives.forEach((d, i) => expect(d.currentPosition).toBeCloseTo(values[i], 6));
      path.dispose();
    }
  });
  it('reports four-axis chain, state and FK through the existing MCP reads', async () => {
    const f = fixture();
    const tools = new McpRobotTools(() => ({ registry: f.registry } as RVViewer));
    const list = JSON.parse(await tools.queryList()); expect(list.robots[0].axisCount).toBe(4); expect(list.robots[0].solver).toBe('chain');
    const chain = JSON.parse(await tools.queryGetChain()); expect(chain.chainDerived).toBe(true); expect(chain.wristMeasurement).toBeNull();
    expect(chain.axes[2].limitsMm).toEqual([-500, 500]); expect(chain.axes[2].limitsDeg).toBeNull();
    const state = JSON.parse(await tools.queryGetState()); expect(state.chainDerived).toBe(true);
    const verify = JSON.parse(await tools.queryVerifyFk()); expect(verify.axisFrames).toHaveLength(4); expect(verify.positionErrorMm).toBe(0);
    expect(JSON.parse(await tools.queryVerifyFk(undefined, undefined, '[0,0,0,0,0,0]')).error).toContain('4');
    const near = singularity(serial(f), [15, -25, 100, 40]);
    expect(Number.isFinite(near.minSingularValue)).toBe(true); expect(near.wristAngleDeg).toBeNull();
  });
  it('refuses SCARA program export and vendor formatting of a four-axis instruction', () => {
    const f = fixture(); ikSolverRegistry.register({ ...provider(), tier: 'pro', maxRobots: Infinity });
    const path = { node: new Object3D(), robot: f.robot } as RVIKPath;
    expect(ikPathToProgram(path).refusal?.message).toBe('robot program export supports 6-axis robots only');
    const prog = newRobotProgram();
    prog.Instructions.push({ JointAngles: [0, 0, 0, 0] } as typeof prog.Instructions[number]);
    const result = new SewSrlPrgPostProcessor().emit(prog);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.message).toBe('robot program export supports 6-axis robots only');
  });
});
