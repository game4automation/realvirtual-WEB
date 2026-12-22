// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import { externalAxisOf } from './rv-external-axis-link';
import { clearProblem, reportProblem } from '../hmi/problems-store';

export function clearRobotPositionFollowerWarning(registry: NodeRegistry, robot: RVRobotIK): void {
  clearProblem(`robot-follower-handover:${registry.getAddressForNode(robot.node) ?? robot.node.uuid}`);
}

/** Only bound followers without a resolved drive need a warning. Resolved axes participate in handover. */
export function warnRobotPositionFollowers(registry: NodeRegistry, robot: RVRobotIK): void {
  const drives = robot.getAxisDrives();
  const rail = externalAxisOf(robot)?.drive;
  const names: string[] = [];
  for (const { instance } of registry.getAll<{ node: Object3D; Position: string | null; followedDrive?: unknown }>('Drive_FollowPosition')) {
    if (!instance.Position || instance.followedDrive) continue;
    for (let node: Object3D | null = instance.node; node; node = node.parent) {
      if (drives.some(drive => drive.node === node) || rail?.node === node) {
        names.push(`'${instance.node.name}' (${instance.Position})`); break;
      }
    }
  }
  const id = `robot-follower-handover:${registry.getAddressForNode(robot.node) ?? robot.node.uuid}`;
  if (!names.length) { clearProblem(id); return; }
  reportProblem({ id, code: 'robot-follower-handover', severity: 'warning', componentType: 'RobotIK',
    title: 'Robot motion has bound position followers',
    detail: `Robot '${robot.node.name}' has bound Drive_FollowPosition followers ${names.join(', ')}. Their drive is unresolved, so robot motion cannot hand over from them.` });
}
