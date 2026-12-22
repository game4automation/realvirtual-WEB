// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import { isReleased } from '../../core/rv-release-gate';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import { robotInput } from '../../core/hmi/robot-path-command-resolution';
import type { RVIKPath } from '../../core/engine/rv-ik-path';
import { currentDriveAngles } from '../../core/engine/rv-ik-authoring';
import { solveRobotToWorldPoseProbe } from '../../core/engine/rv-ik-probe';
import { checkPose, POSE_NO_ROLE_HINT, readWorldMatrix } from '../../core/engine/rv-collision-pose-check';
import { checkPath, type PathCheckParams, type ReachProbeMemo } from './rv-mcp-robot-check';
export type { PathCheckParams } from './rv-mcp-robot-check';

/** The tier fields every answer of the robot tools carries. */
type TierBlock = () => Record<string, unknown>;

/** The nodes of every other robot, for the collision context. */
type OtherRobotNodes = () => Object3D[];

/** Read one hypothetical pose without changing drives, collision state or solve claims. */
export function checkPoseOfRobot(
  viewer: RVViewer | undefined, robot: RVRobotIK, args: { axes?: number[]; targetPath?: string },
  start: number, otherRobots: OtherRobotNodes, tierBlock: TierBlock,
): Record<string, unknown> {
  if ((args.axes !== undefined) === (args.targetPath !== undefined)) return {
    error: 'Provide exactly one of axes or targetPath.', ...tierBlock(),
  };
  const drives = robot.getAxisDrives();
  let values: number[];
  if (args.axes !== undefined) {
    if (!Array.isArray(args.axes) || args.axes.length !== drives.length || args.axes.findIndex(v => typeof v !== 'number' || !Number.isFinite(v)) >= 0) return {
      error: `axes must contain exactly ${drives.length} finite numbers in drive order (degrees / mm).`, ...tierBlock(),
    };
    values = [...args.axes];
  } else {
    if (typeof args.targetPath !== 'string' || !args.targetPath.trim()) return {
      error: 'targetPath must be a non-empty string; provide exactly one of axes or targetPath.', ...tierBlock(),
    };
    const hit = robotInput(viewer?.registry, args.targetPath);
    if ('error' in hit) return { ...hit, ...tierBlock() };
    const target = hit.node;
    const solved = solveRobotToWorldPoseProbe(robot, readWorldMatrix(robot.node), readWorldMatrix(target), currentDriveAngles(robot));
    if (!solved.reachable || !solved.angles) return {
      error: solved.refusal, code: solved.refusalCode, ms: performance.now() - start, ...tierBlock(),
    };
    values = solved.angles;
  }
  const manager = viewer?.collisionManager;
  if (!manager) return { error: POSE_NO_ROLE_HINT, kind: 'no-role', axes: values, ms: performance.now() - start, ...tierBlock() };
  const result = checkPose(manager, robot.node, drives, values, otherRobots());
  if (result.status !== 'ok') return {
    error: result.hint, kind: result.status === 'notReady' ? 'not-ready' : 'no-role',
    axes: values, ms: performance.now() - start, ...tierBlock(),
  };
  return { ...result, axes: values, ms: performance.now() - start, ...tierBlock() };
}

/** Check one path, with the sampling arguments validated and the collision context attached. */
export function checkPathWithCollision(
  viewer: RVViewer | undefined, ikPath: RVIKPath, sampling: PathCheckParams,
  otherRobots: OtherRobotNodes, tierBlock: TierBlock, memo?: ReachProbeMemo,
): Record<string, unknown> {
  for (const [name, min, whole] of [['sampleDeg', 0, false], ['sampleMm', 0, false], ['maxSamples', 2, true]] as const) {
    const value = (sampling as Record<string, unknown>)[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || (whole ? !Number.isInteger(value) || value < min : value <= min)) return {
      error: `${name} must be ${whole ? 'a whole number of at least 2' : 'a finite number greater than zero'}. Omit it to use the default.`, ...tierBlock(),
    };
  }
  // Arrival checks share the target diagnostics, without LIN prediction or collision sampling.
  if (sampling.reachabilityOnly === true) return {
    ...checkPath(ikPath, viewer!.loop.fixedTimeStep, undefined, true, memo), collision: undefined, ...tierBlock(),
  };
  const manager = viewer?.collisionManager;
  const otherRobotNodes = otherRobots();
  if (isReleased('robot.pathQuality')) {
    for (const key of ['turnFlipDeg', 'turnFlipMaxRotationDeg', 'axisDeltaDeg', 'jointTravelRatio', 'minTcpMotion', 'limitMargin'] as const) {
      const value = sampling[key];
      if (value == null) continue;
      const max = key === 'limitMargin' ? .5 : key === 'turnFlipMaxRotationDeg' ? 180 : Infinity;
      if (!Number.isFinite(value) || value <= 0 || value > max) return {
        error: `${key} must be finite and positive${Number.isFinite(max) ? ' and at most ' + max : ''}.`, ...tierBlock(),
      };
    }
  }
  return { ...checkPath(ikPath, viewer!.loop.fixedTimeStep,
    manager ? { ...sampling, manager, otherRobotNodes } : undefined, false, memo, sampling), ...tierBlock() };
}
