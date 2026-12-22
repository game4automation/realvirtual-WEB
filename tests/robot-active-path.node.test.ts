// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { RobotActivePaths, SELECT_ROBOT_PATH } from '../src/core/engine/rv-robot-active-path';
import { robotHoverContextOf } from '../src/core/engine/rv-robot-hover-context';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';

function world(nested = false) {
  const root = new Object3D(), registry = new NodeRegistry(); root.name = 'Project'; registry.registerDocument(root);
  const cell = new Object3D(); cell.name = 'Cell'; root.add(cell);
  if (nested) { setNodeId(cell, 'cell'); registry.registerOccurrence(cell, 'cell'); }
  const robots = [0, 1].map(i => {
    const placement = new Object3D(); placement.name = `Placement${i}`; (nested ? cell : root).add(placement);
    setNodeId(placement, `placement-${i}`);
    const node = new Object3D(); node.name = 'Same robot name'; setNodeId(node, 'same-file-id'); placement.add(node);
    registry.registerOccurrence(placement, `${nested ? 'cell/' : ''}placement-${i}`);
    registry.registerNode(NodeRegistry.computeNodePath(node), node);
    const paths: RVIKPath[] = [];
    const robot = { node, getPaths: () => paths } as unknown as RVRobotIK;
    registry.register('RobotIK', NodeRegistry.computeNodePath(node), robot);
    const add = (name: string, start = false) => {
      const n = new Object3D(); n.name = name; root.add(n); registry.registerNode(NodeRegistry.computeNodePath(n), n);
      const path = { node: n, robot, StartPath: start, targets: [] } as unknown as RVIKPath;
      registry.register('IKPath', NodeRegistry.computeNodePath(n), path); paths.push(path); return path;
    };
    return { robot, paths, add };
  });
  return { root, registry, robots, state: new RobotActivePaths() };
}

describe('active robot path, session state only', () => {
  it('chooses only, then session history, then StartPath, otherwise refuses without guessing', () => {
    const { robots: [r], state, registry } = world();
    expect(state.resolve(r.robot).path).toBeUndefined();
    const a = r.add('A'); expect(state.resolve(r.robot).path).toBe(a);
    const b = r.add('B'); expect(state.resolve(r.robot)).toEqual({ reason: SELECT_ROBOT_PATH });
    b.StartPath = true; expect(state.resolve(r.robot).path).toBe(b);
    expect(state.used(a)).toBe(true); expect(state.resolve(r.robot).path).toBe(a);
    expect(state.used(a)).toBe(false);
    expect(state.touch(registry, new Object3D())).toBe(false);
    r.paths.splice(0, 1); expect(state.resolve(r.robot).path).toBe(b);
    state.clear(); expect(state.resolve(r.robot).path).toBe(b);
  });
  it.each([false, true])('keeps equal file ids in two %s occurrences independent', nested => {
    const { robots: [a, b], state, registry } = world(nested);
    expect(registry.getAddressForNode(a.robot.node)).toBe(`${nested ? 'cell/' : ''}placement-0#same-file-id`);
    expect(registry.getAddressForNode(b.robot.node)).toBe(`${nested ? 'cell/' : ''}placement-1#same-file-id`);
    const a1 = a.add('A1'), a2 = a.add('A2'), b1 = b.add('B1'), b2 = b.add('B2');
    state.used(a2); state.used(b1);
    expect(state.resolve(a.robot).path).toBe(a2); expect(state.resolve(b.robot).path).toBe(b1);
    state.touch(registry, b2.node); expect(state.resolve(b.robot).path).toBe(b2);
    expect(state.resolve(a.robot).path).toBe(a2);
    const child = new Object3D(); a.robot.node.add(child);
    // Backend content may fall back to a registered ancestor for selection.
    expect(robotHoverContextOf(registry, { contentNode: child, node: b.robot.node })?.robot).toBe(a.robot);
    registry.registerNode(NodeRegistry.computeNodePath(child), child);
    expect(robotHoverContextOf(registry, { contentNode: child, node: b.robot.node })?.robot).toBe(a.robot);
    state.touch(registry, a1.node); expect(state.resolve(a.robot).path).toBe(a1);
  });
  it('uses point membership, including points outside the robot tree, and rejects two robots', () => {
    const { robots: [a, b], registry, state, root } = world();
    const a1 = a.add('A1'), a2 = a.add('A2'), b1 = b.add('B1');
    const node = new Object3D(); node.name = 'Point'; root.add(node); registry.registerNode('Project/Point', node);
    const target = { node } as RVIKTarget; registry.register('IKTarget', 'Project/Point', target);
    (a2.targets as RVIKTarget[]).push(target); state.touch(registry, node);
    expect(state.resolve(a.robot).path).toBe(a2);
    expect(robotHoverContextOf(registry, { node })).toEqual({ robot: a.robot, point: target });
    (b1.targets as RVIKTarget[]).push(target); state.touch(registry, node);
    expect(robotHoverContextOf(registry, { node })).toBeNull();
    expect(state.resolve(a.robot).path).toBe(a2);
    (a1.targets as RVIKTarget[]).push(target); state.clear(); state.touch(registry, node);
    expect(state.resolve(a.robot)).toEqual({ reason: SELECT_ROBOT_PATH });
  });
});
