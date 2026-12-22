// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKPath } from './rv-ik-path';
import type { NodeRegistry } from './rv-node-registry';

export const SELECT_ROBOT_PATH = 'Select a path of this robot first';

/** Session state keyed by the live occurrence, never by a file-local NodeId. */
export class RobotActivePaths {
  private recent = new WeakMap<RVRobotIK, RVIKPath>();

  used(path: RVIKPath): boolean {
    const robot = path.robot;
    if (!robot || !robot.getPaths().includes(path)) return false;
    const before = this.resolve(robot).path;
    this.recent.set(robot, path);
    return before !== this.resolve(robot).path;
  }

  resolve(robot: RVRobotIK, availablePaths: readonly RVIKPath[] = robot.getPaths()): { path?: RVIKPath; reason?: string } {
    const paths = availablePaths.filter(p => p.robot === robot);
    if (paths.length === 1) return { path: paths[0] };
    const recent = this.recent.get(robot);
    if (recent && paths.includes(recent)) return { path: recent };
    const start = paths.find(p => p.StartPath);
    return start ? { path: start } : { reason: paths.length ? SELECT_ROBOT_PATH : 'This robot has no path' };
  }

  /** Ambiguous shared points never choose a robot or an arbitrary member path. */
  touch(registry: NodeRegistry, node: Object3D): boolean {
    const path = registry.componentOn<RVIKPath>(node, 'IKPath');
    if (path) return this.used(path);
    if (!registry.componentOn(node, 'IKTarget')) return false;
    const members = registry.getAll<RVIKPath>('IKPath').map(p => p.instance)
      .filter(p => p.targets.some(t => t.node === node));
    const robots = new Set(members.map(p => p.robot).filter((r): r is RVRobotIK => !!r));
    if (robots.size !== 1) return false;
    const robot = members[0].robot!;
    const active = this.resolve(robot).path;
    if (members.length === 1) return this.used(members[0]);
    if (active && members.includes(active)) return this.used(active);
    return false;
  }

  clear(): void { this.recent = new WeakMap(); }
}

const states = new WeakMap<NodeRegistry, RobotActivePaths>();
export function robotActivePaths(registry: NodeRegistry): RobotActivePaths {
  let state = states.get(registry);
  if (!state) { state = new RobotActivePaths(); states.set(registry, state); }
  return state;
}
