// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVDrive } from './rv-drive';
import type { RVRobotIK } from './rv-robot-ik';
import { externalAxisOf } from './rv-external-axis-link';
import { getCapabilities, getPickableTypes } from './rv-component-registry';

/**
 * Determine the primary node type from cached data or registry.
 * `ownNodeOnly` (editor exact-node picks) skips the parent-chain walk —
 * the type must describe the resolved node itself, not an ancestor.
 */
export function resolveHoverNodeType(registry: NodeRegistry, node: Object3D, ownNodeOnly = false): string {
  // Fast path: check cached type from scene loader
  const cachedType = node.userData?._rvType as string | undefined;
  if (cachedType) return cachedType;

  // Check registered component types on this node via registry
  const path = registry.getPathForNode(node);
  if (path) {
    const types = registry.getComponentTypes(path);
    for (const t of types) {
      if (getCapabilities(t).pick !== 'none') return t;
    }
    if (types.length > 0) return types[0];
  }

  if (ownNodeOnly) {
    const rv = node.userData?.realvirtual;
    if (rv && typeof rv === 'object') {
      const keys = Object.keys(rv as Record<string, unknown>);
      if (keys.length > 0) return keys[0];
    }
    return 'Unknown';
  }

  // Walk up parent chain to find a hoverable type — derived from the
  // capabilities registry. Only inherited robot axis drives use the robot's type.
  for (const type of getPickableTypes()) {
    const component = registry.findInParent(node, type);
    if (component) {
      if (type === 'Drive' && isRobotAxisDrive(registry, node, component as RVDrive)) return 'RobotIK';
      return type;
    }
  }

  // Fallback: check realvirtual userData keys
  const rv = node.userData?.realvirtual;
  if (rv && typeof rv === 'object') {
    const keys = Object.keys(rv as Record<string, unknown>);
    if (keys.length > 0) return keys[0];
  }

  return 'Unknown';
}


function isRobotAxisDrive(registry: NodeRegistry, node: Object3D, drive: RVDrive): boolean {
  const robot = registry.findInParent<RVRobotIK>(node, 'RobotIK');
  return !!robot && (robot.getAxisDrives().includes(drive) || externalAxisOf(robot)?.drive === drive);
}

/** Robot links expose axis details only after selecting the Drive node itself. */
export function suppressRobotDrive(registry: NodeRegistry | null | undefined, node: Object3D,
  selected: readonly Object3D[] = []): boolean {
  if (!registry) return false;
  const drive = registry.findInParent<RVDrive>(node, 'Drive');
  return !!drive && isRobotAxisDrive(registry, node, drive)
    && !selected.some(n => n === node && !!registry.componentOn(n, 'Drive'));
}
