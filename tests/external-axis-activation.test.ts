// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plan-2397 9.6c: real GLB bytes, feature loader, component lifecycle and placement bake. */
import { afterEach, expect, it, vi } from 'vitest';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, type Booted } from './helpers/nested-placement-fixture';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { executeValue } from './helpers/execute-value';
import { group, withComponent } from './fixtures/bake-fixture';

let boot: Booted | null = null;
let doc: AssetDocument | null = null;
let release: (() => void) | null = null;
afterEach(() => {
  release?.(); release = null;
  setActiveAssetContext(null); doc?.dispose(); doc = null;
  boot?.h.dispose(); boot = null;
  resetProblemsForTests(); vi.restoreAllMocks();
});

const ref = (address: string) => ({ type: 'ComponentReference', address, componentType: 'RobotIK' });
const axisProblems = () => getProblems().filter(p => p.componentType === 'ExternalAxis');
function railCell(linked: boolean) {
  const tree = addressedRobotTree(); tree.name = 'RailActivation';
  const robot = tree.children[0];
  const rail = withComponent(group('Rail'), 'Drive', {
    Direction: 'LinearX', UseLimits: true, LowerLimit: 0, UpperLimit: 3000,
  });
  setNodeId(rail, 'nid-rail'); tree.add(rail); rail.add(robot);
  if (linked) withComponent(rail, 'ExternalAxis', { Robot: ref('#nid-addressed-robot'), Role: 'RobotBase' });
  return { tree, rail };
}

it('activates ExternalAxis from the main GLB before component construction and builds the link', async () => {
  boot = await bootRealLoaderViewer();
  const viewer = boot.h.viewer;
  expect(viewer.features.isActive('external-axis')).toBe(false);
  const prescan = vi.spyOn(viewer.features, 'ensureForComponentTypes');
  const { tree } = railCell(true);
  await viewer.loadModel('axis.glb', { data: await exportAssetGlb(tree, tree.name) });
  await viewer.whenSceneReady();
  expect(viewer.features.statuses().find(s => s.id === 'external-axis'))
    .toMatchObject({ state: 'active', trigger: 'component:ExternalAxis' });
  expect(prescan.mock.calls.some(([types]) => [...types].includes('ExternalAxis'))).toBe(true);
  const registry = viewer.registry!;
  expect(registry.getAll('ExternalAxis')).toHaveLength(1);
  const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  expect(externalAxisOf(robot)?.drive.node).toBe(registry.getNodeByAddress('nid-rail'));
  expect(axisProblems()).toEqual([]);
}, 60_000);

it('keeps the feature declared and unloaded when the GLB has no ExternalAxis', async () => {
  boot = await bootRealLoaderViewer();
  const viewer = boot.h.viewer;
  const ensure = vi.spyOn(viewer.features, 'ensure');
  const { tree } = railCell(false);
  await viewer.loadModel('no-axis.glb', { data: await exportAssetGlb(tree, tree.name) });
  await viewer.whenSceneReady();
  expect(viewer.features.statuses().find(s => s.id === 'external-axis'))
    .toMatchObject({ state: 'declared', activation: ['component:ExternalAxis'] });
  expect(ensure.mock.calls.filter(([id]) => id === 'external-axis')).toEqual([]);
  expect(viewer.registry!.getAll('ExternalAxis')).toHaveLength(0);
  expect(externalAxisOf(viewer.registry!.getAll<RVRobotIK>('RobotIK')[0].instance)).toBeNull();
}, 60_000);

it('activates on setExternalAxis and rebuilds the runtime assignment on undo and redo', async () => {
  ensureIkCommandsRegistered(); boot = await bootRealLoaderViewer();
  const viewer = boot.h.viewer;
  const { tree } = railCell(false);
  await viewer.loadModel('runtime-axis.glb', { data: await exportAssetGlb(tree, tree.name), preserveHierarchy: true });
  await viewer.whenSceneReady();
  expect(viewer.features.isActive('external-axis')).toBe(false);
  vi.spyOn(viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  doc = scratchAssetDocument(viewer, 'Axis activation');
  setActiveAssetContext({ viewer, doc });
  const ensure = vi.spyOn(viewer.features, 'ensure');
  expect(JSON.parse(await executeValue(viewer, 'ik.robot.setExternalAxis', { robot: '#nid-addressed-robot', drive: '#nid-rail' })))
    .toMatchObject({ ok: true });
  expect(ensure).toHaveBeenCalledWith('external-axis', 'command:ik.robot.setExternalAxis');
  expect(viewer.features.isActive('external-axis')).toBe(true);
  const registry = viewer.registry!;
  const robot = () => registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  const drive = registry.getNodeByAddress('nid-rail')!;
  expect(externalAxisOf(robot())?.drive.node).toBe(drive);
  expect(doc.document.ops).toHaveLength(1);
  await doc.undo();
  expect(drive.userData.realvirtual.ExternalAxis).toBeUndefined();
  expect(registry.getAll('ExternalAxis')).toHaveLength(0);
  expect(externalAxisOf(robot())).toBeNull();
  expect(doc.document.canUndo()).toBe(false);
  await doc.redo();
  expect(drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref('#nid-addressed-robot'));
  expect(registry.getAll('ExternalAxis')).toHaveLength(1);
  expect(externalAxisOf(robot())?.drive.node).toBe(drive);
  expect(axisProblems()).toEqual([]);
}, 60_000);

it('keeps a main-document reference pending during real placement decode and binds after materialization', async () => {
  boot = await bootRealLoaderViewer();
  const viewer = boot.h.viewer;
  let entered!: () => void;
  const decoding = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  // Only delay the real parser: ModelCache still verifies bytes, prepares and bakes the placement.
  const loader = { parseAsync: async (...args: Parameters<typeof gltfLoader.parseAsync>) => {
    entered(); await gate; return gltfLoader.parseAsync(...args);
  } } as unknown as GLTFLoader;
  viewer.placements.setModelCache(new ModelCache(loader, {
    uber: () => viewer.placementUberMaterial, isWebGPU: () => viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
  const robotTree = addressedRobotTree();
  const { tree, rail } = railCell(true);
  rail.remove(rail.children[0]);
  rail.userData.realvirtual.ExternalAxis.Robot = ref('nid-placement#nid-addressed-robot');
  rail.add(referenceNode('RobotPlacement', 'nid-placement', dataUrlOf(await exportAssetGlb(robotTree, robotTree.name)),
    true, [0, 0, 0], 'cat:activation-robot'));
  const seenProblems: unknown[] = [];
  const off = subscribeProblems(() => seenProblems.push(...axisProblems()));
  try {
    await viewer.loadModel('pending-robot.glb', { data: await exportAssetGlb(tree, tree.name) });
    await decoding;
    expect(viewer.placements.state).toBe('materializing');
    expect(viewer.features.isActive('external-axis')).toBe(true);
    const registry = viewer.registry!;
    const axis = registry.getAll<RVExternalAxis>('ExternalAxis')[0].instance;
    expect(registry.resolveRef(axis.node, ref('nid-placement#nid-addressed-robot')).status).toBe('pending');
    axis.refresh();
    expect(axisProblems()).toEqual([]);
    expect(seenProblems).toEqual([]);
    expect(registry.getAll('RobotIK')).toHaveLength(0);
    release!();
    await viewer.whenSceneReady();
    const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    expect(registry.getAddressForNode(robot.node)).toBe('nid-placement#nid-addressed-robot');
    expect(externalAxisOf(robot)?.drive.node).toBe(axis.node);
    expect(axis.node.userData.realvirtual.ExternalAxis.Robot).toEqual(ref('nid-placement#nid-addressed-robot'));
    expect(boot.added).toHaveLength(1);
    expect(axisProblems()).toEqual([]);
    expect(seenProblems).toEqual([]);
  } finally { release!(); off(); }
}, 60_000);
