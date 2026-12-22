// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { beginRobotJog, robotJogOf, updateRobotJogs } from '../src/core/engine/rv-robot-jog';
import { stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import * as toolPose from '../src/core/engine/rv-robot-tool-pose';
import * as transforms from '../src/core/engine/rv-node-transform';
import * as authoring from '../src/core/engine/rv-ik-authoring';
import * as axisAngles from '../src/core/engine/rv-axis-angle-utils';
import * as problems from '../src/core/hmi/problems-store';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';

const allocations = vi.hoisted(() => ({ Matrix4: 0, Vector3: 0, Quaternion: 0 }));
// Count the public constructors used by the TCP helper, including changed-pose reads.
vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof import('three')>();
  const counted = <T extends typeof actual.Matrix4 | typeof actual.Vector3 | typeof actual.Quaternion>(name: keyof typeof allocations, ctor: T) =>
    new Proxy(ctor, { construct(target, args, newTarget) {
      allocations[name]++; return Reflect.construct(target, args, newTarget);
    } });
  return { ...actual, Matrix4: counted('Matrix4', actual.Matrix4), Vector3: counted('Vector3', actual.Vector3), Quaternion: counted('Quaternion', actual.Quaternion) };
});
// Isolate Jog/TCP work; the browser suite exercises the real overlay and gestures.
vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'local'; isDragging = false; attach() {} update() {} dispose() {}
} }));

const cleanup: Array<() => void> = [];
afterEach(() => {
  stopAllRobotManualMotions(); cleanup.splice(0).reverse().forEach(f => f());
  releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  problems.resetProblemsForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  setDriveSpeedOverride(1);
});
function fixture() {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  const robot = r.robots[0].robot;
  const host = { camera: r.viewer.camera, renderer: r.viewer.renderer, scene: r.scene, controls: r.viewer.controls,
    present: () => true, changed() {}, markRenderDirty() {}, markShadowsDirty() {} };
  const start = () => {
    expect(beginRobotJog(robot, host, 'Model/Robot0', 'world')).toBeUndefined();
    return robotJogOf(robot)!;
  };
  return { ...r, robot, start };
}
function resetAllocations() { allocations.Matrix4 = allocations.Vector3 = allocations.Quaternion = 0; }
function expectNoPoseAllocations() { expect(allocations).toEqual({ Matrix4: 0, Vector3: 0, Quaternion: 0 }); }

describe('Jog retained inputs and TCP synchronization', () => {
  // plan-2676 D5: the global factor (0.5 here on purpose) is more or fewer fixed steps per frame, never a
  // shorter step - so half a second of nominal steps now does what one second at factor 0.5 did before.
  it('ignores stationary invalid speed channels, runs nominal steps at any global factor and replaces an unfinished goal', () => {
    const r = fixture(), session = r.start(), joints = r.robot.getAxisDrives();
    const starts = joints.map(d => d.currentPosition);
    joints.forEach(d => { d.TargetSpeed = 0; }); joints[0].TargetSpeed = 20; joints[1].TargetSpeed = 80;
    const result = authoring.solveRobotToWorldPose(r.robot, session.target.matrixWorld, starts);
    const first = starts.map((v, i) => v + (i === 0 ? 20 : i === 1 ? 40 : 0));
    const solve = vi.spyOn(authoring, 'solveRobotToWorldPose').mockReturnValue({ ...result, reachable: true, angles: first });
    session.configure({ speedPercent: 50 }); setDriveSpeedOverride(.5);
    session.requestPose(); session.step(.5);
    expect(joints[0].currentPosition - starts[0]).toBeCloseTo(5);
    expect(joints[1].currentPosition - starts[1]).toBeCloseTo(10);
    expect(session.reason).toBeUndefined();
    const before = joints.map(d => d.currentPosition), replacement = before.map((v, i) => v - (i === 0 ? 10 : i === 1 ? 20 : 0));
    solve.mockReturnValue({ ...result, reachable: true, angles: replacement });
    session.requestPose(); session.step(.5);
    expect(joints[0].currentPosition - before[0]).toBeCloseTo(-5);
    expect(joints[1].currentPosition - before[1]).toBeCloseTo(-10);
    const held = joints.map(d => d.currentPosition); session.step(0); // no sim time, no motion
    expect(joints.map(d => d.currentPosition)).toEqual(held);
    session.step(.5);
    expect(joints.map(d => d.currentPosition)).toEqual(replacement);
    expect(solve).toHaveBeenCalledTimes(2);
  });
  it.each(['cobot', 'spherical', 'canonical-spherical'] as const)('does no idle refresh or pose allocation, then resyncs once for a moved drive (%s)', kind => {
    const r = fixture();
    if (kind !== 'cobot') {
      const chain = r.robot.getJointChain()!;
      r.robot.WristType = 'Spherical';
      vi.spyOn(r.robot, 'getPieperJointChain').mockReturnValue({ ...chain,
        ...(kind === 'canonical-spherical' ? { pieperFlange: {
          baseFromChain: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
          flangeToOpw: { pos: [0, 0, 0], quat: [0, 0, 0, 1] }, toolOffsetUnity: [.1, 0, 0],
        } } : {}),
      });
    }
    const session = r.start(), before = session.target.matrixWorld.clone();
    const tcp = vi.spyOn(toolPose, 'currentRobotToolWorld'), refresh = vi.spyOn(transforms, 'refreshWorldMatricesDeep');
    resetAllocations();
    for (let i = 0; i < 60; i++) updateRobotJogs();
    expect(tcp).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled(); expectNoPoseAllocations();
    const drive = r.robot.getAxisDrives()[0]; drive.currentPosition += 30; drive.applyToNode();
    resetAllocations();
    for (let i = 0; i < 60; i++) updateRobotJogs();
    expect(tcp).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1); expectNoPoseAllocations();
    expect(session.target.matrixWorld.equals(before)).toBe(false);
    const expected = toolPose.currentRobotToolWorld(r.robot)!;
    session.target.matrixWorld.elements.forEach((value, i) => expect(value).toBeCloseTo(expected.elements[i], 12));
  });

  it('reuses seed, options and resolved buffers and restores the TCP after a solved gesture even with unchanged drive values', () => {
    const r = fixture(), session = r.start(), joints = r.robot.getAxisDrives();
    const result = authoring.solveRobotToWorldPose(r.robot, session.target.matrixWorld, joints.map(d => d.currentPosition));
    result.reachable = true; result.angles = joints.map(d => d.currentPosition);
    const solve = vi.spyOn(authoring, 'solveRobotToWorldPose').mockReturnValue(result);
    const current = vi.spyOn(authoring, 'currentDriveAngles'), resolve = vi.spyOn(axisAngles, 'resolveAxisPositions');
    const expected = session.target.matrixWorld.clone();
    const tcp = vi.spyOn(toolPose, 'currentRobotToolWorld');
    for (let i = 0; i < 2; i++) {
      session.target.position.x += .1; session.target.updateMatrixWorld(true); session.requestPose();
      updateRobotJogs(); expect(tcp).toHaveBeenCalledTimes(i);
      session.step(); updateRobotJogs();
      expect(tcp).toHaveBeenCalledTimes(i + 1);
      expect(session.target.matrixWorld.elements).toEqual(expected.elements);
    }
    expect(current).not.toHaveBeenCalled();
    expect(solve.mock.calls[0][2]).toBe(solve.mock.calls[1][2]);
    expect(solve.mock.calls[0][4]).toBe(solve.mock.calls[1][4]);
    expect(solve.mock.calls[0][4]).toEqual({ claim: false, external: { mode: 'Fixed', valueMm: undefined } });
    expect(resolve.mock.calls[0][2]).toBe(resolve.mock.calls[1][2]);
    tcp.mockClear(); updateRobotJogs(); expect(tcp).not.toHaveBeenCalled();
  });

  it('reports only changed refusal reasons, retaining the original timestamp until recovery or a new reason', () => {
    const r = fixture(), session = r.start(), id = 'robot-jog-unreachable:Model/Robot0';
    const report = vi.spyOn(problems, 'reportProblem');
    const rejectInvalid = () => {
      session.target.position.x = NaN; session.target.updateMatrixWorld(true); session.requestPose(); session.step();
    };
    rejectInvalid(); const first = problems.getProblem(id)!;
    rejectInvalid(); expect(report).toHaveBeenCalledTimes(1); expect(problems.getProblem(id)).toBe(first);
    const result = authoring.solveRobotToWorldPose(r.robot, session.target.matrixWorld, null);
    const solve = vi.spyOn(authoring, 'solveRobotToWorldPose').mockReturnValue({ ...result, reachable: false, refusal: 'Different refusal' });
    session.requestPose(); session.step();
    const changed = problems.getProblem(id)!;
    expect(report).toHaveBeenCalledTimes(2); expect(changed.detail).toBe('Different refusal');
    session.requestPose(); session.step(); expect(report).toHaveBeenCalledTimes(2); expect(problems.getProblem(id)).toBe(changed);
    solve.mockReturnValue({ ...result, reachable: true, angles: r.robot.getAxisDrives().map(d => d.currentPosition) });
    session.requestPose(); session.step(); expect(problems.getProblem(id)).toBeUndefined(); expect(session.reason).toBeUndefined();
    rejectInvalid(); expect(report).toHaveBeenCalledTimes(3); expect(problems.getProblem(id)).toBeDefined();
    stopAllRobotManualMotions(); expect(problems.getProblem(id)).toBeUndefined();
  });
});
