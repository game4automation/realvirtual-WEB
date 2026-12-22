// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2379 Phase 2, tests 9.6: the `MotionGroup.Kinematics` reference through the
 * real save and load paths — save/reload keeps the address, a rename changes
 * nothing, two placements of one file resolve inside their own occurrence,
 * removal and restore, and a late placement that resolves once its content arrives.
 */
import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { kinematicsDiagnostics, resolveMotionKinematics } from '@rv-private/plc/rv-motion-kinematics';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, documentBytes } from './helpers/nested-placement-fixture';
import { group, withComponent } from './fixtures/bake-fixture';

const ROBOT = '#nid-addressed-robot';

/** The addressed robot asset plus a Robot MotionGroup that references it by address. */
async function cellBytes(): Promise<ArrayBuffer> {
  registerMotionComponents();
  const root = addressedRobotTree();
  const motion = withComponent(group('Motion'), 'MotionGroup', {
    Kind: 'Robot', Variable: 'robot', Kinematics: { type: 'ComponentReference', componentType: 'RobotIK', address: ROBOT },
  });
  setNodeId(motion, 'nid-motion'); root.add(motion);
  return exportAssetGlb(root, root.name);
}

const groupsOf = (root: Object3D) => {
  const out: Object3D[] = [];
  root.traverse(node => { if (node.userData.realvirtual?.MotionGroup) out.push(node); });
  return out;
};

describe('MotionGroup.Kinematics reference lifecycle (9.6)', () => {
  it('saves the address, reloads it, survives a rename, a removal and its restore', async () => {
    const bytes = await cellBytes();
    const json = readGlbJson(bytes)! as { nodes: Array<{ name?: string; extras?: { realvirtual?: { MotionGroup?: { Kinematics?: unknown } } } }> };
    expect(json.nodes.find(n => n.name === 'Motion')?.extras?.realvirtual?.MotionGroup?.Kinematics)
      .toMatchObject({ address: ROBOT });
    const bakeRegistry = new BakeRegistry();
    const loaded = await loadBakedGLB('motion-robot.glb', new Scene(), { data: bytes, bakeRegistry });
    try {
      const [motion] = groupsOf(loaded.root); expect(motion).toBeTruthy();
      const robot = loaded.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
      const ref = motion.userData.realvirtual.MotionGroup.Kinematics;
      expect(resolveMotionKinematics(motion, loaded.registry), JSON.stringify({ ref, resolved: loaded.registry.resolveRef(motion, ref), robotPath: loaded.registry.getPathForNode(robot.node) })).toMatchObject({ robot, pending: false, wrongType: false });
      // A rename is not identity (node-identity 1, 13).
      robot.node.name = 'RenamedRobot';
      expect(resolveMotionKinematics(motion, loaded.registry).robot).toBe(robot);
      // Removal: the address stays, the reference is reported unresolved, never guessed.
      loaded.registry.unregisterSubtree(robot.node);
      const removed = resolveMotionKinematics(motion, loaded.registry);
      expect(removed.robot).toBeNull();
      expect(kinematicsDiagnostics(removed, ['J1', 'J2', 'J3', 'J4', 'J5', 'J6']).map(d => d.reason)[0]).toMatch(/^kinematics-(unresolved|type)$/);
      expect(motion.userData.realvirtual.MotionGroup.Kinematics).toMatchObject({ address: ROBOT });
      // Restore: the same address resolves to the robot again.
      loaded.registry.registerDocument(loaded.root);
      const robotPath = NodeRegistry.computeNodePath(robot.node);
      loaded.registry.registerNode(robotPath, robot.node); loaded.registry.register('RobotIK', robotPath, robot);
      const restored = resolveMotionKinematics(motion, loaded.registry);
      expect(restored.robot, JSON.stringify({ restored: { ...restored, robot: !!restored.robot },
        ref: loaded.registry.resolveRef(motion, motion.userData.realvirtual.MotionGroup.Kinematics).status,
        path: loaded.registry.getPathForNode(robot.node) })).toBe(robot);
    } finally {
      bakeRegistry.releaseAll(); loaded.bakedAsset?.dispose();
    }
  });

  it('resolves each of two placements of the same file to the robot of its own occurrence', async () => {
    const url = dataUrlOf(await cellBytes());
    const bytes = await documentBytes([
      { id: 'nid-cell-a', name: 'CellA', url },
      { id: 'nid-cell-b', name: 'CellB', url, pos: [15, 0, 0] },
    ]);
    const { h } = await bootRealLoaderViewer();
    try {
      await h.viewer.loadModel('motion-layout.glb', { data: bytes });
      await h.viewer.whenSceneReady();
      const registry = h.viewer.registry!;
      const groups = groupsOf(h.viewer.scene);
      expect(groups).toHaveLength(2);
      const robots = groups.map(motion => resolveMotionKinematics(motion, registry).robot);
      expect(robots.every(Boolean)).toBe(true);
      expect(robots[0]).not.toBe(robots[1]);
      groups.forEach((motion, i) => expect(registry.docOccurrenceOf(robots[i]!.node)).toBe(registry.docOccurrenceOf(motion)));
    } finally {
      h.dispose();
    }
  });

  it('a reference into a placement that is still loading is pending, then resolves when its content is registered', () => {
    const registry = new NodeRegistry(), scene = new Scene(); scene.name = 'Cell';
    const motion = new Object3D(); motion.name = 'Motion'; setNodeId(motion, 'motion'); scene.add(motion);
    motion.userData.realvirtual.MotionGroup = { Kind: 'Robot', Kinematics: { type: 'ComponentReference', componentType: 'RobotIK', address: 'placement#nid-robot' } };
    const placement = new Object3D(); placement.name = 'Placement'; setNodeId(placement, 'placement'); placement.userData._layoutId = 'placement';
    scene.add(placement);
    registry.registerDocument(scene);
    expect(resolveMotionKinematics(motion, registry)).toMatchObject({ pending: true, robot: null });
    expect(kinematicsDiagnostics(resolveMotionKinematics(motion, registry), ['J1'])).toEqual([]);
    const content = new Object3D(); content.name = 'Content'; setNodeId(content, 'content');
    const robotNode = new Object3D(); robotNode.name = 'Robot'; setNodeId(robotNode, 'nid-robot'); content.add(robotNode);
    placement.add(content);
    registry.registerOccurrence(placement, 'placement', { contentRoot: content });
    const robot = { node: robotNode } as unknown as RVRobotIK, robotPath = NodeRegistry.computeNodePath(robotNode);
    registry.registerNode(robotPath, robotNode); registry.register('RobotIK', robotPath, robot);
    expect(resolveMotionKinematics(motion, registry)).toMatchObject({ pending: false, robot });
  });
});
