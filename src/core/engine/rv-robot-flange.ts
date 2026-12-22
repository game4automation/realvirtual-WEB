// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { ParentOf } from './rv-kinematic-logical-parents';
import type { RVRobotIK } from './rv-robot-ik';
import { toolTransformOf } from './rv-robot-tool-change-port';

/** Physical flange/tool0 on the resolved chain, distinct from the A6 drive. */
export function robotFlangeNode(robot: RVRobotIK): Object3D | null {
  const drives = robot.getAxisDrives();
  return namedChainFlange(drives[drives.length - 1]?.node ?? null, robot.getTcpNode(), robot.getKinematicParentOf());
}

/**
 * Resolve a named physical flange on the chain from the last drive to its TCP.
 * These names select a frame, never resolve a stored reference. A gripper's own
 * "Flange" below tool0 must not replace the robot's tool0. Prefer tool0, then
 * the flange closest to the last drive. No search outside the resolved chain.
 * Null means the rig supplies no named frame; callers retain the last-drive
 * fallback and must report that physical flange orientation is unverified.
 */
export function namedChainFlange(
  lastDrive: Object3D | null,
  tcp: Object3D | null,
  parentOf: ParentOf = node => node.parent,
): Object3D | null {
  if (!lastDrive) return null;
  const chain: Object3D[] = [];
  const seen = new Set<Object3D>();
  let node = tcp ?? lastDrive;
  while (node && !seen.has(node)) {
    seen.add(node);
    chain.push(node);
    if (node === lastDrive) break;
    const tool = toolTransformOf(node);
    node = (tool ? tool.parent : parentOf(node))!;
  }
  if (chain[chain.length - 1] !== lastDrive) return null;
  chain.reverse();
  // Deliberate display-name heuristic (contract-node-identity rule 13), limited
  // to the resolved lastDrive->TCP chain: choose a physical export frame, never
  // identity or a stored reference. No match returns null; callers fall back to
  // the last drive with a warning that flange orientation remains unverified.
  const name = (n: Object3D) => String(n.userData?._rvOrigName ?? n.name).toLowerCase();
  return chain.find(n => name(n) === 'tool0') ?? chain.find(n => name(n) === 'flange') ?? null;
}
