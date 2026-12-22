// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { ROOT_OCCURRENCE } from '../engine/rv-node-id';

export function uniqueName(parent: Object3D | undefined, base: string): string {
  let name = base, i = 1;
  while (parent?.children.some(n => n.name === name)) name = `${base}_${i++}`;
  return name;
}

/** Both explicit New path and implicit Teach use the same Program1, Program2, ... sequence. */
export function nextRobotProgramName(parent: Object3D): string {
  let index = 1;
  while (uniqueName(parent, `Program${index}`) !== `Program${index}`) index++;
  return `Program${index}`;
}

/** A placed robot's new program belongs beside the outermost placement in the project. */
export function robotProgramParent(registry: NodeRegistry, robot: RVRobotIK): { parent: Object3D; parentPath: string } {
  let parent = robot.node;
  for (let n: Object3D | null = robot.node; n; n = n.parent) if (registry.isReferenceNode(n)) parent = n.parent ?? parent;
  const parentPath = registry.getPathForNode(parent);
  if (parentPath == null || (parent !== registry.rootOfOccurrence(ROOT_OCCURRENCE) && registry.docOccurrenceOf(parent) !== ROOT_OCCURRENCE)) throw new Error('The program parent must belong to the project document');
  return { parent, parentPath };
}
