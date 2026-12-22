// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real loader/lifecycle; the public FK oracle tests the authoring plumbing, not WASM accuracy. */
import { Matrix4, Quaternion, Vector3 } from 'three';
import { expect, vi } from 'vitest';
import { addressedRobotTree } from './addressed-robot-fixture';
import { bootRealLoaderViewer } from './nested-placement-fixture';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { group, withComponent } from '../fixtures/bake-fixture';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { ikSolverRegistry } from '../../src/core/engine/rv-ik-solver';
import { chainFk } from '../../src/core/engine/rv-robot-fk';
import { applyLocalPose } from '../../src/core/engine/rv-node-transform';
import { refreshWorldMatrix } from '../../src/core/engine/rv-world-matrix';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../../src/core/engine/rv-ik-path';
import type { RVDrive } from '../../src/core/engine/rv-drive';
import type { ExternalSolveRequest } from '../../src/core/engine/rv-ik-external-types';
import { fkOracleProvider } from './robot-fk-oracle';

export const INITIAL = [20, -15, 25, 10, -20, 15];
export const MOVED = [-15, 20, -10, 15, 5, 20];
const ref = (address: string, componentType: string) => ({ type: 'ComponentReference', address, componentType });

/** `ikPathVisualizer: false` switches the user intent for the core `ik-path-visualizer` plugin off before
 * the load (plan-2695 P2 installs it in every viewer on the RobotIK/IKPath/IKTarget trigger). Its reach
 * probe runs a cold Fixed `solveExternal` and would show up in tests that count the edit path's requests. */
export async function authoringRailFixture(
  withRail = true, mode: 'Fixed' | 'Auto' = 'Auto', options: { ikPathVisualizer?: boolean } = {},
) {
  const tree = addressedRobotTree(); tree.name = 'RailCell';
  // Parallel joints keep both samples at the same TCP orientation: one translate gesture reaches the second pose.
  tree.traverse(n => { if (n.userData.realvirtual?.Drive) n.userData.realvirtual.Drive.Direction = 'RotationZ'; });
  const robotTree = tree.children[0];
  Object.assign(robotTree.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: 0.1, c2: 0.2, c3: 0.1, c4: 0.1 });
  robotTree.remove(robotTree.getObjectByName('ExistingPath')!);
  const railNode = withComponent(group('Rail'), 'Drive', {
    Direction: 'LinearX', UseLimits: true, LowerLimit: 0, UpperLimit: 3000,
  });
  setNodeId(railNode, 'nid-rail'); tree.add(railNode); railNode.add(robotTree);
  if (withRail) withComponent(railNode, 'ExternalAxis', { Robot: ref('#nid-addressed-robot', 'RobotIK'), Role: 'RobotBase' });
  const pathNode = withComponent(group('Path'), 'IKPath', {
    RobotIK: ref('#nid-addressed-robot', 'RobotIK'), Path: [ref('#nid-target', 'IKTarget')],
  });
  setNodeId(pathNode, 'nid-path'); tree.add(pathNode);
  const targetNode = withComponent(group('Target'), 'IKTarget', {
    AxisPos: INITIAL, ExternalAxisMode: mode, ExternalAxisPos: 500,
  });
  setNodeId(targetNode, 'nid-target'); pathNode.add(targetNode);
  const boot = await bootRealLoaderViewer();
  try {
    const viewer = boot.h.viewer;
    if (options.ikPathVisualizer === false) viewer.setPluginUserEnabled('ik-path-visualizer', false);
    await viewer.loadModel('rail-authoring.glb', { data: await exportAssetGlb(tree, tree.name), preserveHierarchy: true });
    await viewer.whenSceneReady();
    const registry = viewer.registry!;
    const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    const path = registry.getAll<RVIKPath>('IKPath')[0].instance;
    const target = path.targets[0];
    const rail = registry.componentOn<RVDrive>(registry.getNodeByAddress('nid-rail')!, 'Drive')!;
    const chain = robot.getJointChain()!;
    expect(chain).not.toBeNull();
    const oracle = fkOracleProvider(chain);
    const samples: Array<{ angles: number[]; railMm: number; world: Matrix4 }> = [];
    function teach(angles: number[], railMm: number) {
      const fk = oracle.teach(angles);
      const pos = new Vector3(...fk.pos);
      if (withRail) pos.x -= railMm / 1000;
      const world = new Matrix4().compose(pos, new Quaternion(...fk.quat), new Vector3(1, 1, 1));
      samples.push({ angles, railMm, world });
      return world;
    }
    const initialWorld = teach(INITIAL, 500);
    const movedWorld = teach(MOVED, mode === 'Auto' ? 900 : 500);
    const requests: ExternalSolveRequest[] = [];
    const solveExternal = vi.fn((req: ExternalSolveRequest) => {
      requests.push(structuredClone(req));
      const sample = samples.find(s => {
        const p = new Vector3().setFromMatrixPosition(s.world);
        return p.distanceTo(new Vector3(...req.pos)) < 1e-6
          && (req.mode === 'Auto' || Math.abs(req.valueMm - s.railMm) < 1e-6);
      });
      return { status: sample ? 'Ok' as const : 'Unreachable' as const,
        externalAxisMm: sample?.railMm ?? req.valueMm, solutions: sample ? [{ angles: [...sample.angles], reachable: true }] : [],
        cost: 0, probes: 1, closedForm: true };
    });
    ikSolverRegistry.register({ ...oracle, solveExternal });
    ikSolverRegistry.resetLiveSolveClaims();
    const p = new Vector3(), q = new Quaternion(), s = new Vector3();
    initialWorld.decompose(p, q, s);
    applyLocalPose(target.node, p.toArray(), q.toArray());
    function poseRail(mm: number) {
      rail.currentPosition = mm;
      rail.applyToNode();
      // The loader freezes the robot's local matrix. Refresh the parent chain explicitly;
      // updateWorldMatrix can leave its world pose at the last rendered frame.
      refreshWorldMatrix(robot.node);
    }
    poseRail(withRail ? 1700 : 0);
    const nodePath = registry.getPathForNode(target.node)!;
    return { boot, viewer, registry, robot, path, target, rail, chain, nodePath, initialWorld, movedWorld, requests, solveExternal, teach, poseRail };
  } catch (error) { boot.h.dispose(); throw error; }
}
