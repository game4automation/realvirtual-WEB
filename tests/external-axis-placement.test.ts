// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootNestedViewer, bootRealLoaderViewer, dataUrlOf, referenceNode, INNER_URL, SLIDE_NODE_ID, type Booted } from './helpers/nested-placement-fixture';
import { group, withComponent } from './fixtures/bake-fixture';

let boot: Booted | null = null;
afterEach(() => { boot?.open(); boot?.h.dispose(); boot = null; resetExternalAxisLinks(); resetProblemsForTests(); });
const ref = (address: string) => ({ type: 'ComponentReference', address, componentType: 'RobotIK' });
const axisProblems = () => getProblems().filter(p => p.code === 'external-axis-config');
function rail(robotRef: unknown) {
  const n = withComponent(group('Rail'), 'Drive', { Direction: 'LinearX', UseLimits: true, LowerLimit: 0, UpperLimit: 3000 });
  setNodeId(n, 'nid-rail');
  return withComponent(n, 'ExternalAxis', { Robot: robotRef, Role: 'RobotBase' });
}

it.each([false, true])('accepts a rail in the containing document addressing a robot inside a nested placement (placed assembly: %s)', async nested => {
  const robotTree = addressedRobotTree();
  const url = dataUrlOf(await exportAssetGlb(robotTree, robotTree.name));
  const assembly = group('Assembly');
  const r = rail(ref('nid-robot-placement#nid-addressed-robot')); assembly.add(r);
  r.add(referenceNode('RobotPlacement', 'nid-robot-placement', url, true, [0, 0, 0], 'cat:placed-robot'));
  const tree = nested ? group('Cell').add(referenceNode('AssemblyPlacement', 'nid-assembly',
    dataUrlOf(await exportAssetGlb(assembly, assembly.name)), true, [0, 0, 0], 'cat:placed-assembly')) : assembly;
  boot = await bootRealLoaderViewer();
  await boot.h.viewer.loadModel('placed-axis.glb', { data: await exportAssetGlb(tree, tree.name) });
  await boot.h.viewer.whenSceneReady();
  const registry = boot.h.viewer.registry!;
  const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  const link = externalAxisOf(robot);
  expect(link).not.toBeNull();
  expect(registry.docOccurrenceOf(link!.drive.node)).toBe(nested ? 'nid-assembly' : '');
  expect(registry.docOccurrenceOf(robot.node)).toBe(nested ? 'nid-assembly/nid-robot-placement' : 'nid-robot-placement');
  expect(axisProblems()).toEqual([]);
});

it('rejects a web-written outward path before placement checks and keeps unresolved or ambiguous addresses unresolved', async () => {
  const robotTree = addressedRobotTree(); robotTree.name = 'Cell';
  const railNode = rail(ref('#nid-addressed-robot'));
  // Keep the rail below the asset root: the loader unwraps a sole empty leaf,
  // and Drive/ExternalAxis on an asset root are not carried onto the placement.
  railNode.add(group('Carriage'));
  const railTree = group('RailAsset').add(railNode);
  robotTree.add(referenceNode('RailPlacement', 'nid-rail-placement', dataUrlOf(await exportAssetGlb(railTree, railTree.name)), true, [0, 0, 0], 'cat:rail'));
  boot = await bootRealLoaderViewer();
  await boot.h.viewer.loadModel('outward-axis.glb', { data: await exportAssetGlb(robotTree, robotTree.name) });
  await boot.h.viewer.whenSceneReady();
  const registry = boot.h.viewer.registry!;
  const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  expect(registry.getAll('ExternalAxis')).toHaveLength(1);
  const axis = registry.getAll<RVExternalAxis>('ExternalAxis')[0].instance;
  expect(registry.docOccurrenceOf(axis.node)).toBe('nid-rail-placement');
  // An address is scoped to its file: #robot cannot reach the root document's robot.
  expect(registry.resolveRef(axis.node, ref('#nid-addressed-robot')).status).toBe('unresolved');
  expect(axisProblems()).toEqual([expect.objectContaining({ detail: expect.stringContaining('robot-unresolved') })]);
  const path = registry.getPathForNode(robot.node)!;
  const raw = axis.node.userData.realvirtual.ExternalAxis;
  // The general registry can find it, but a stored robot reference cannot use a web-written path.
  raw.Robot = { type: 'ComponentReference', componentType: 'RobotIK', path };
  expect(registry.storedComponent(axis.node, raw.Robot, 'RobotIK')).toBe(robot);
  axis.refresh();
  expect(externalAxisOf(robot)).toBeNull();
  expect(axisProblems()).toEqual([expect.objectContaining({ severity: 'warning', componentType: 'ExternalAxis',
    detail: expect.stringContaining('robot-unresolved') })]);
  expect(getProblems()).toContainEqual(expect.objectContaining({
    code: 'robot-reference-path', severity: 'error', detail: expect.stringContaining(`ExternalAxis.Robot contains the path "${path}"`),
  }));
  for (const robotRef of [ref('#missing'), { type: 'ComponentReference', unresolvedPath: path, reason: 'ambiguous', componentType: 'RobotIK' }]) {
    raw.Robot = robotRef; axis.refresh();
    expect(axisProblems()).toEqual([expect.objectContaining({ detail: expect.stringContaining('robot-unresolved') })]);
    expect(externalAxisOf(robot)).toBeNull();
    expect(raw.Robot).toBe(robotRef);
  }
});

it('keeps an unmaterialized robot reference pending and reports robot-unresolved only after materialization', async () => {
  boot = await bootNestedViewer({ gate: INNER_URL });
  const tree = group('Cell');
  const r = rail(ref(`nid-pending#${SLIDE_NODE_ID}`)); tree.add(r);
  r.add(referenceNode('PendingRobot', 'nid-pending', INNER_URL, true, [0, 0, 0], 'cat:pending'));
  await boot.h.viewer.loadModel('pending-axis.glb', { data: await exportAssetGlb(tree, tree.name) });
  expect(boot.h.viewer.placements.state).toBe('materializing');
  const registry = boot.h.viewer.registry!;
  const axis = registry.getAll<RVExternalAxis>('ExternalAxis')[0].instance;
  expect(registry.resolveRef(axis.node, ref(`nid-pending#${SLIDE_NODE_ID}`)).status).toBe('pending');
  axis.refresh();
  expect(axisProblems()).toEqual([]);
  boot.open();
  await boot.h.viewer.whenSceneReady();
  // The materialized fixture has a Drive at this address, but no RobotIK: now it is an actual typed miss.
  expect(axisProblems()).toEqual([expect.objectContaining({ detail: expect.stringContaining('robot-unresolved') })]);
});
