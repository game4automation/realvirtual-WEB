// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { IKPathMotionSnapshot, RVIKPath } from '../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { resolveAxisPositions } from '../src/core/engine/rv-axis-angle-utils';
import { buildAxesTween, snapToPose } from '../src/behaviors/_shared/robot-ik-des';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

function fixture() {
  const root = new Object3D(); root.name = 'Robot';
  const drives = Array.from({ length: 6 }, (_, i) => {
    const node = new Object3D(); node.name = `A${i + 1}`; root.add(node);
    const drive = new RVDrive(node);
    drive.Direction = DriveDirection.RotationZ;
    drive.UseLimits = true; drive.LowerLimit = -190; drive.UpperLimit = 190;
    drive.TargetSpeed = 100; drive.UseAcceleration = false;
    drive.initDrive();
    return drive;
  });
  const target = new RVIKTarget(new Object3D());
  target.node.name = 'Target';
  target.AxisPos = [10, 10, 10, -307, 10, 10];
  const path = new RVIKPath(new Object3D());
  // Exercise the actual writer boundaries independently of solver availability.
  const replay = path as unknown as {
    _axisDrives: RVDrive[];
    _activeSegment: IKPathMotionSnapshot;
    _linTarget: RVIKTarget;
    _linDist: number;
    _linPos: number;
    _linSpeed: number;
    solveStep: () => number[] | null;
    drivePtpToTarget: (target: RVIKTarget) => void;
    stepLinear: (dt: number) => void;
  };
  replay._axisDrives = drives;
  const robot = { node: root, getAxisDrives: () => drives } as RVRobotIK;
  return { root, drives, target, replay, robot };
}

function state(drives: RVDrive[]) {
  return drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, d.isRunning,
    ...d.node.position.toArray(), ...d.node.quaternion.toArray()]);
}

afterEach(resetProblemsForTests);

describe('plan-2305 B2 atomic pose writers', () => {
  it('normalizes legacy AxisPos on PTP replay without rewriting the target', () => {
    const { drives, target, replay } = fixture();
    const stored = [...target.AxisPos];
    replay.drivePtpToTarget(target);
    expect(drives[3].targetPosition).toBe(53);
    expect(target.AxisPos).toEqual(stored);
  });

  it('normalizes a complete LIN sample before writing any axis', () => {
    const { drives, target, replay } = fixture();
    drives[3].currentPosition = 50;
    replay._activeSegment = new IKPathMotionSnapshot(target);
    replay._linTarget = target; replay._linDist = 1; replay._linPos = .1; replay._linSpeed = .1;
    replay.solveStep = () => [...target.AxisPos];
    replay.stepLinear(.01);
    expect(drives[3].currentPosition).toBe(53);
    expect(drives.map(d => d.currentPosition)).toEqual([10, 10, 10, 53, 10, 10]);
    expect(target.AxisPos[3]).toBe(-307);
  });

  it.each(['authoring', 'snap', 'PTP', 'LIN'] as const)('refuses an invalid LAST axis atomically: %s', mode => {
    const { drives, target, replay, robot } = fixture();
    drives[5].LowerLimit = -10; drives[5].UpperLimit = 10;
    target.AxisPos[5] = 90;
    const before = state(drives);
    const stored = [...target.AxisPos];
    if (mode === 'authoring') expect(applyAnglesToDrives(robot, target.AxisPos)).toBe(false);
    if (mode === 'snap') expect(snapToPose(robot, target.AxisPos)).toBe(false);
    if (mode === 'PTP') replay.drivePtpToTarget(target);
    if (mode === 'LIN') {
      replay._activeSegment = new IKPathMotionSnapshot(target);
      replay._linTarget = target; replay._linDist = 1; replay._linPos = .1; replay._linSpeed = .1;
      replay.solveStep = () => [...target.AxisPos];
      replay.stepLinear(.01);
    }
    expect(state(drives)).toEqual(before);
    expect(target.AxisPos).toEqual(stored);
    if (mode === 'PTP' || mode === 'LIN') expect(getProblems().some(p => p.detail.includes('joint limits'))).toBe(true);
  });

  it('leaves reusable output unchanged when the last axis fails', () => {
    const { drives, target } = fixture();
    drives[5].LowerLimit = -1; drives[5].UpperLimit = 1;
    const out = [123];
    expect(resolveAxisPositions(target.AxisPos, drives, out)).toBeNull();
    expect(out).toEqual([123]);
  });

  it('normalizes DES events and refuses an invalid phase before producing an event', () => {
    const { robot, drives, target } = fixture();
    const anchor = { node: robot.node, getAxisDrives: () => drives, getTcpNode: () => null };
    const tween = buildAxesTween(anchor, target.AxisPos, 1);
    expect(tween.tween.kind).toBe('axes');
    if (tween.tween.kind === 'axes') expect(tween.tween.phases[0].axes[3].to).toBe(53);
    drives[5].LowerLimit = -1; drives[5].UpperLimit = 1;
    const before = state(drives);
    expect(() => buildAxesTween(anchor, target.AxisPos, 1)).toThrow(/joint limits/);
    expect(state(drives)).toEqual(before);
  });
});
