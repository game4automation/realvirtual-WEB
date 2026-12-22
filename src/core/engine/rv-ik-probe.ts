// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// The write-free pose probe (plan-2420). Lazy code only (the MCP robot tools and their tests):
// the eager graph keeps just the shared solve body in rv-ik-authoring.ts.

import { Matrix4, type Object3D } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVDrive } from './rv-drive';
import { chainFromAxisDrives, isSerialAxisCount } from './rv-robot-chain';
import { solveWorldPose, type IkSolveOutcome } from './rv-ik-authoring';
import { toolTransformOf } from './rv-robot-tool-change-port';

/** Solve with caller-composed matrices, without refreshing nodes or claiming a live slot. */
export function solveRobotToWorldPoseProbe(
  robot: RVRobotIK, baseWorld: Matrix4, targetWorld: Matrix4, seed: readonly number[] | null,
): IkSolveOutcome {
  // The serial getter refreshes scene matrices and physical units. Derive its
  // probe chain on private transform views instead, including cold-cache solves.
  const rig = isSerialAxisCount(robot.getAxisDrives().length) ? serialProbeRig(robot, baseWorld) : null;
  return solveWorldPose(robot, targetWorld, seed, undefined, { claim: false }, { baseWorld, rig });
}

/** Transform-only views isolate the existing serial-chain unit refresh from the scene. */
export function serialProbeRig(robot: RVRobotIK, baseWorld: Matrix4): RVRobotIK {
  const nodes = new Map<Object3D, Object3D>();
  const viewOf = (node: Object3D): Object3D => {
    const cached = nodes.get(node);
    if (cached) return cached;
    const tool = toolTransformOf(node);
    const parentNode = tool ? tool.parent : node.parent;
    const parent = parentNode ? viewOf(parentNode) : null;
    const matrix = tool ? tool.local.clone() : node.matrixAutoUpdate
      ? new Matrix4().compose(node.position, node.quaternion, node.scale) : node.matrix.clone();
    const matrixWorld = parent ? new Matrix4().multiplyMatrices(parent.matrixWorld, matrix) : matrix.clone();
    const view = Object.create(node) as Object3D;
    const position = node.position.clone(), quaternion = node.quaternion.clone(), scale = node.scale.clone();
    if (tool) matrix.decompose(position, quaternion, scale);
    Object.defineProperties(view, { parent: { value: parent }, matrix: { value: matrix }, matrixWorld: { value: matrixWorld },
      position: { value: position }, quaternion: { value: quaternion }, scale: { value: scale } });
    nodes.set(node, view);
    return view;
  };
  const root = viewOf(robot.node);
  root.matrixWorld.copy(baseWorld);
  const drives = robot.getAxisDrives().map(drive => {
    const view = Object.create(drive) as RVDrive;
    Object.defineProperty(view, 'node', { value: viewOf(drive.node) });
    return view;
  });
  const tcp = robot.getTcpNode();
  const chain = chainFromAxisDrives(root, drives, tcp ? viewOf(tcp) : null);
  const rig = Object.create(robot) as RVRobotIK;
  Object.defineProperties(rig, { node: { value: root }, getJointChain: { value: () => chain } });
  return rig;
}
