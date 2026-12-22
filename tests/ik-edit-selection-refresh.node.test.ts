// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { SelectionSnapshot } from '../src/core/engine/rv-selection-manager';

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => null }));

let plugin: IKTargetEditPlugin | null = null;
afterEach(() => {
  plugin?.dispose(); plugin = null;
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  releaseAllAxes(); vi.unstubAllGlobals();
});

it('selects a target by membership and keeps its controller across content refreshes', async () => {
  vi.stubGlobal('window', new EventTarget());
  const scene = new Scene(); scene.name = 'Model';
  const registry = new NodeRegistry();
  const robotNode = new Object3D(); robotNode.name = 'Robot'; scene.add(robotNode);
  const drives: RVDrive[] = [];
  let parent = robotNode;
  for (let i = 0; i < 6; i++) {
    const node = new Object3D(); node.name = `A${i}`; node.position.y = .1; parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.initDrive(); drives.push(drive);
  }
  const pathNode = new Object3D(); pathNode.name = 'Path'; scene.add(pathNode);
  const targetNode = new Object3D(); targetNode.name = 'Target'; scene.add(targetNode);
  scene.traverse(node => setNodeId(node, node.name));
  registry.registerDocument(scene);
  scene.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const ref = (node: Object3D, componentType: string) => ({ type: 'ComponentReference', address: registry.getAddressForNode(node)!, componentType });
  for (const drive of drives) registry.register('Drive', NodeRegistry.computeNodePath(drive.node), drive);
  robotNode.userData.realvirtual = { RobotIK: { Axis: drives.map(d => ref(d.node, 'Drive')),
    a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 } };
  const context = { root: scene, scene, registry, signalStore: new SignalStore(), expectSceneReady: true } as unknown as ComponentContext;
  const robot = new RVRobotIK(robotNode);
  robot.WristType = 'NonSpherical';
  robot.init(context); registry.register('RobotIK', NodeRegistry.computeNodePath(robotNode), robot);
  const target = new RVIKTarget(targetNode); target.AxisPos = [1, 2, 3, 4, 5, 6];
  registry.register('IKTarget', NodeRegistry.computeNodePath(targetNode), target);
  pathNode.userData.realvirtual = { IKPath: { RobotIK: ref(robotNode, 'RobotIK'), Path: [ref(targetNode, 'IKTarget')] } };
  const path = new RVIKPath(pathNode); path.init(context);
  registry.register('IKPath', NodeRegistry.computeNodePath(pathNode), path);
  scene.updateMatrixWorld(true);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [{ angles: [1, 2, 3, 4, 5, 6], reachable: true }] });
  let snapshot: SelectionSnapshot = { nodes: [targetNode], primaryNode: targetNode,
    selectedPaths: [registry.getPathForNode(targetNode)!], primaryPath: registry.getPathForNode(targetNode)! };
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (type: string, payload: unknown) => { for (const cb of events.get(type) ?? []) cb(payload); };
  const viewer = { scene, registry, selectionManager: { getSnapshot: () => snapshot },
    renderer: { domElement: { style: {} } }, controls: { enabled: true },
    on(type: string, cb: (payload: unknown) => void) {
      if (!events.has(type)) events.set(type, new Set()); events.get(type)!.add(cb);
      return () => events.get(type)!.delete(cb);
    }, emit,
  } as unknown as RVViewer;
  Object.assign(viewer, { getPlugin: () => true, features: { ensure: async () => {} }, markRenderDirty() {} });
  activateRobotTools(viewer); pointEditorDocument.refusal = () => undefined;
  plugin = new IKTargetEditPlugin(); plugin.init(viewer);
  emit('selection-changed', snapshot);
  expect(ikEditStore.getSnapshot()?.path).toBe(registry.getPathForNode(targetNode));
  expect(ikEditStore.getController()).not.toBeNull();
  for (const value of [10, 20]) {
    ikEditStore.getController()!.setPose('x', value);
    emit('component-field-changed', { componentType: 'IKPath', fieldName: 'Path' });
    emit('component-reloaded', { componentType: 'IKPath' });
    await vi.waitFor(() => expect((plugin as unknown as { _poseEditPending: boolean })._poseEditPending).toBe(false));
    expect(ikEditStore.getController()).not.toBeNull();
    expect(ikEditStore.getSnapshot()?.poseMm[0]).toBe(value);
    expect(target.AxisPos).toEqual([1, 2, 3, 4, 5, 6]);
  }
  // Removing membership must close the session even if the node stays selected.
  pathNode.userData.realvirtual.IKPath.Path = []; path.rebuildTargets(registry);
  emit('component-field-changed', { componentType: 'IKPath', fieldName: 'Path' });
  await Promise.resolve();
  expect(ikEditStore.getController()).toBeNull();
  snapshot = { nodes: [], primaryNode: null, selectedPaths: [], primaryPath: null };
  emit('selection-changed', snapshot);
  expect(ikEditStore.getController()).toBeNull();
  path.dispose();
});
