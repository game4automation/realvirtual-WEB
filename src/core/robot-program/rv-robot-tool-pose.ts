// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotFlangeNode } from '../engine/rv-robot-flange';
import { targetPoseInBase } from '../engine/rv-ik-solver';
import { gltfPoseToExport, type Quat, type Vec3 } from './rv-robot-coord';
import type { RobotToolPose } from './rv-robot-program';
import { chainFk, orientationErrorDeg, positionErrorMm } from '../engine/rv-robot-fk';
import { Matrix4 } from 'three';
import { readToolWorldMatrix } from '../engine/rv-robot-tool-change-port';

/** Read the full physical flange->TCP pose without moving or writing the rig. */
export function measureRobotToolPose(robot: RVRobotIK): { pose?: RobotToolPose; warnings: string[] } {
  const warnings: string[] = [];
  const namedFlange = robotFlangeNode(robot);
  const axes = robot.getAxisDrives();
  const flange = namedFlange ?? axes[axes.length - 1]?.node;
  if (!namedFlange) {
    warnings.push('No named tool0/flange node is provided on this robot chain. '
      + 'The export retains the last-axis drive frame as the flange; its physical flange orientation is unverified.');
  }
  const tcp = robot.getTcpNode();
  if (flange && tcp) {
    const flangeWorld = readToolWorldMatrix(flange, new Matrix4());
    const tcpWorld = readToolWorldMatrix(tcp, new Matrix4());
    const pos: Vec3 = [0, 0, 0];
    const quat: Quat = [0, 0, 0, 1];
    targetPoseInBase(flangeWorld, tcpWorld, pos, quat, 'chain');
    // The physical tool always includes the TCP node's rotation. In Flange
    // mode the spherical solver's legacy target mapping is not a rigid tool
    // transform: check the physical chain here, and let the converter's F21
    // check use getPieperJointChain()/TcpOrientationSource for target semantics.
    // Comparing both ends detects stale chain TCP geometry without moving axes.
    const chain = robot.getJointChain();
    if (!chain || !axes.length) {
      warnings.push(`tool pose not verified: no physical FK chain (${robot.effectiveTcpOrientationSource()}).`);
      return { warnings };
    }
    const baseWorld = readToolWorldMatrix(robot.node, new Matrix4());
    const axisWorld = readToolWorldMatrix(axes[axes.length - 1].node, new Matrix4());
    const fk = chainFk(chain, axes.map(d => d.currentPosition));
    const tcpPos: Vec3 = [0, 0, 0], tcpQuat: Quat = [0, 0, 0, 1];
    const axisPos: Vec3 = [0, 0, 0], axisQuat: Quat = [0, 0, 0, 1];
    targetPoseInBase(baseWorld, tcpWorld, tcpPos, tcpQuat, 'chain');
    targetPoseInBase(baseWorld, axisWorld, axisPos, axisQuat, 'chain');
    const position = Math.max(positionErrorMm(fk.tcp.pos, tcpPos), positionErrorMm(fk.flange.pos, axisPos));
    const rotation = Math.max(orientationErrorDeg(fk.tcp.quat, tcpQuat), orientationErrorDeg(fk.flange.quat, axisQuat));
    if (!Number.isFinite(position) || !Number.isFinite(rotation) || position > 1 || rotation > 1) {
      warnings.push(`tool pose not verified: physical chain FK differs by ${position.toFixed(3)} mm / ${rotation.toFixed(3)} deg (${robot.effectiveTcpOrientationSource()}).`);
      return { warnings };
    }
    return { pose: gltfPoseToExport(pos, quat), warnings };
  }
  warnings.push('A full flange-to-TCP tool pose cannot be measured without resolved flange and TCP nodes.');
  warnings.push('tool pose not verified: resolved flange and TCP nodes are required.');
  return { warnings };
}
