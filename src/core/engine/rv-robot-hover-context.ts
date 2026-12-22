// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKTarget } from './rv-ik-target';
import type { RVIKPath } from './rv-ik-path';

import type { RVViewer } from '../rv-viewer';
import { robotTools } from './rv-robot-tools-port';
import type { PointEditCandidate } from './rv-robot-tools-types';
export interface RobotHoverContext { robot: RVRobotIK; point?: RVIKTarget; candidate?: PointEditCandidate }

/** The hit has passed all picking gates. No rays, names or active-path inference here. */
export function robotHoverContextOf(registry: NodeRegistry, hit: { contentNode?: Object3D; node?: Object3D } | null,
  pathSnapshot?: () => readonly { instance: RVIKPath }[], viewer?: RVViewer): RobotHoverContext | null {
  const content = hit?.contentNode ?? hit?.node;
  if (!content) return null;
  for (let node: Object3D | null = content; node; node = node.parent) if (!node.visible) return null;
  const point = registry.componentOn<RVIKTarget>(content, 'IKTarget');
  if (!point) {
    const candidate = viewer ? robotTools.pointKinds?.(viewer).candidate(content, false, pathSnapshot) : null;
    if (candidate) return { robot: candidate.robot, candidate };
    const robot = registry.findInParent<RVRobotIK>(content, 'RobotIK');
    return robot ? { robot } : null;
  }
  let robot: RVRobotIK | null = null;
  // A menu revision can share this lazy snapshot with its active-path and
  // membership queries. Unrelated hits still do not enumerate paths.
  const paths = pathSnapshot?.() ?? registry.getAll<RVIKPath>('IKPath');
  for (const { instance: path } of paths) {
    if (!path.robot || !path.targets.includes(point)) continue;
    if (robot && robot !== path.robot) return null;
    robot = path.robot;
  }
  if (robot) return { robot, point };
  const candidate = viewer ? robotTools.pointKinds?.(viewer).candidate(content, false, pathSnapshot) : null;
  return candidate ? { robot: candidate.robot, candidate } : null;
}
