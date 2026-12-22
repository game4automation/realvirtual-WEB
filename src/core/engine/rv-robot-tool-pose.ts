// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import { chainFk, createChainFkResult } from './rv-robot-fk';
import { refreshWorldMatricesDeep } from './rv-node-transform';

/** Retain per caller when reading a spherical tool frame repeatedly (e.g. Jog). */
export class RobotToolPoseScratch {
  readonly matrix = new Matrix4();
  readonly position = new Vector3();
  readonly quaternion = new Quaternion();
  readonly scale = new Vector3(1, 1, 1);
  readonly angles: number[] = [];
  readonly fk = createChainFkResult();
}

/** Shared current-tool frame for authoring and Teach, including canonical spherical flanges.
 * With scratch, the returned spherical matrix is borrowed until the next read using it. */
export function currentRobotToolWorld(robot: RVRobotIK, scratch?: RobotToolPoseScratch): Matrix4 | null {
  if (robot.node.matrixWorldAutoUpdate) robot.node.updateWorldMatrix(true, false);
  refreshWorldMatricesDeep(robot.node);
  const drives = robot.getAxisDrives();
  if (drives.length === 6 && robot.WristType === 'Spherical') {
    const chain = robot.getPieperJointChain(), flange = drives[5]?.node;
    if (!chain || !flange) return null;
    const out = scratch ?? new RobotToolPoseScratch();
    if (chain.pieperFlange) {
      for (let i = 0; i < drives.length; i++) out.angles[i] = drives[i].currentPosition;
      const pose = chainFk(chain, out.angles, out.fk).tcp;
      return out.matrix.compose(out.position.fromArray(pose.pos), out.quaternion.fromArray(pose.quat), out.scale)
        .premultiply(robot.node.matrixWorld);
    }
    return out.matrix.compose(out.position.fromArray(chain.tcpLocalOffset), out.quaternion.fromArray(chain.tcpLocalRot), out.scale)
      .premultiply(flange.matrixWorld);
  }
  return robot.getTcpNode()?.matrixWorld ?? drives.at(-1)?.node.matrixWorld ?? null;
}
