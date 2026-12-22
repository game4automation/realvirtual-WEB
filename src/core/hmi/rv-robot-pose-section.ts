// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Read-only "Pose in robot frame" row of a selected `RobotIK` (plan-2379).
 *
 * Shows the six numbers a PLC `MC_MoveDirectAbsolute` / `MC_GroupReadActualPosition`
 * uses for this robot (CoordSystem MCS): the TCP of the current joint angles,
 * position in millimetres and rotation as Euler X, Y, Z in degrees, in the frame
 * of the `RobotIK` node — the pose contract of `poseToChain` / `chainToPose`.
 * A runtime readout (inspector-editors 8): never an editor, never stored; the
 * second row copies the values as an ST array literal.
 */
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { chainFk } from '../engine/rv-robot-fk';
import { chainToPose } from '../engine/rv-robot-pose';
import { runtimeRow } from './rv-component-section';

/** The six pose numbers of the robot's current joint angles, or null without a joint chain. */
export function robotFramePose(robot: RVRobotIK): number[] | null {
  const chain = robot.getJointChain();
  if (!chain) return null;
  const angles = robot.getAxisDrives().map(drive => drive.currentPosition);
  const tcp = chainFk(chain, angles).tcp;
  return chainToPose(tcp.pos, tcp.quat);
}

/** ST array literal with three decimals, e.g. `[500.000, 0.000, ...]`. */
export function poseStLiteral(pose: readonly number[]): string {
  return `[${pose.map(value => (Object.is(value, -0) ? 0 : value).toFixed(3)).join(', ')}]`;
}

/** Change key of the shown pose (the panel's poll compares it). */
export function robotPoseKey(viewer: RVViewer, nodePath: string | null): string {
  const robot = nodePath ? robotAt(viewer, nodePath) : null;
  return robot ? String(robotFramePose(robot)) : '';
}
function robotAt(viewer: RVViewer, nodePath: string): RVRobotIK | null {
  const node = viewer.registry?.getNode(nodePath);
  return node ? viewer.registry!.componentOn<RVRobotIK>(node, 'RobotIK') : null;
}

/** Virtual read-only section for a selected RobotIK node, or null. */
export function buildRobotPoseVirtualComponent(viewer: RVViewer, nodePath: string | null): { type: string; data: Record<string, unknown> } | null {
  const robot = nodePath ? robotAt(viewer, nodePath) : null;
  if (!robot) return null;
  const pose = robotFramePose(robot);
  if (!pose) return { type: 'Robot pose', data: { 'Pose in robot frame': runtimeRow('no joint chain') } };
  const f = (value: number) => value.toFixed(2);
  const literal = poseStLiteral(pose);
  return { type: 'Robot pose', data: {
    'Pose in robot frame': runtimeRow(`${f(pose[0])}, ${f(pose[1])}, ${f(pose[2])} mm | ${f(pose[3])}, ${f(pose[4])}, ${f(pose[5])} °`),
    'Copy as ST array': runtimeRow(literal, { onClick: () => { void navigator.clipboard?.writeText(literal).catch(() => undefined); } }),
  } };
}
