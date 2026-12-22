// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { reapplySchemaForComponent } from '../src/core/hmi/scene/rv-scene-executors';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

/** No GLB needed: real drives and the real asset op/history path over a serial rig. */
function fixture() {
  const scene = new Scene(), root = new Group(), registry = new NodeRegistry();
  root.name = 'Robot'; scene.add(root);
  const dirs = [DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationY,
    DriveDirection.RotationX, DriveDirection.RotationY, DriveDirection.RotationX];
  const positions = [[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]];
  const axes: RVDrive[] = [];
  let parent: Object3D = root;
  const spacer = new Object3D(); spacer.name = 'Spacer';
  for (let i = 0; i < 6; i++) {
    if (i === 2) { parent.add(spacer); parent = spacer; }
    const node = new Object3D(); node.name = `A${i + 1}`; node.position.fromArray(positions[i]); parent.add(node);
    node.userData.realvirtual = { Drive: { Direction: dirs[i], ReverseDirection: false, UseLimits: true, LowerLimit: -170, UpperLimit: 170 } };
    const drive = new RVDrive(node);
    drive.Direction = dirs[i]; drive.UseLimits = true; drive.LowerLimit = -170; drive.UpperLimit = 170;
    drive.initDrive(); axes.push(drive); parent = node;
  }
  const tcp = new Object3D(); tcp.name = 'TCP'; tcp.position.set(.1, .02, .03); parent.add(tcp);
  scene.updateMatrixWorld(true);
  let id = 0;
  root.traverse(n => {
    setNodeId(n, `cache-${id++}`);
    registry.registerNode(NodeRegistry.computeNodePath(n), n);
  });
  registry.registerDocument(root);
  for (const d of axes) registry.register('Drive', NodeRegistry.computeNodePath(d.node), d);
  const rootPath = NodeRegistry.computeNodePath(root);
  root.userData.realvirtual = { ...root.userData.realvirtual, RobotIK: {
    Axis: axes.map(d => ({ type: 'ComponentReference', address: registry.getAddressForNode(d.node)!, componentType: 'Drive' })),
    TCP: { address: registry.getAddressForNode(tcp)! }, WristType: 'Spherical',
  } };
  const signalStore = new SignalStore(), transportManager = new RVTransportManager(); transportManager.scene = scene;
  const robot = new RVRobotIK(root);
  registry.register('RobotIK', rootPath, robot);
  robot.init({ registry, signalStore, transportManager, scene, root, expectSceneReady: true });
  robot.onSceneReady();
  const viewer = {
    scene, registry, signalStore, transportManager, drives: axes,
    get currentModelRoot() { return root; },
    on() { return () => {}; }, emit() {}, markRenderDirty() {}, markShadowsDirty() {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  return { robot, axes, spacer, tcp, viewer, rootPath, doc: scratchAssetDocument(viewer), registry };
}

function measured(robot: RVRobotIK) {
  const chain = robot.getJointChain(), adapter = robot.getOpwAdapter();
  expect(chain).not.toBeNull(); expect(adapter, robot.getOpwAdapterRejection() ?? '').not.toBeNull();
  expect(robot.getJointChain()).toBe(chain); expect(robot.getOpwAdapter()).toBe(adapter);
  return { chain, adapter: adapter! };
}

describe('plan-2305 R1 #12 / R2-5: kinematic caches follow authoring history', () => {
  it('TcpOrientationSource edit, undo and redo invalidate adapter C while preserving the TCP-node chain', async () => {
    const f = fixture();
    try {
      const home = measured(f.robot), nodeChain = f.robot.getJointChain()!;
      expect(f.robot.TcpOrientationSource).toBe('Flange');
      expect(f.robot.getPieperJointChain()!.pieperFlange?.toolOffsetUnity).toEqual([0, 0, 0]);
      await f.doc.setField(f.rootPath, 'RobotIK', 'TcpOrientationSource', 'TcpNode', undefined);
      expect(f.robot.TcpOrientationSource).toBe('TcpNode');
      const edited = measured(f.robot);
      expect(edited.adapter).not.toBe(home.adapter);
      expect(f.robot.getPieperJointChain()!.tcpLocalOffset).toEqual(nodeChain.tcpLocalOffset);
      expect(f.robot.getPieperJointChain()!.pieperFlange).toBeUndefined();
      expect(f.robot.getJointChain()!.tcpLocalOffset).toEqual(nodeChain.tcpLocalOffset);
      await f.doc.undo();
      expect(f.robot.TcpOrientationSource).toBe('Flange');
      const undone = measured(f.robot);
      expect(undone.adapter).not.toBe(edited.adapter);
      expect(f.robot.getPieperJointChain()!.pieperFlange?.toolOffsetUnity).toEqual([0, 0, 0]);
      await f.doc.redo();
      expect(f.robot.TcpOrientationSource).toBe('TcpNode');
      expect(measured(f.robot).adapter).not.toBe(undone.adapter);
    } finally { f.doc.dispose(); }
  });

  it('direct field changes invalidate the adapter without changing the Cobot chain', () => {
    const f = fixture();
    try {
      const nodeChain = f.robot.getJointChain(), first = measured(f.robot).adapter;
      f.robot.TcpOrientationSource = 'TcpNode';
      expect(f.robot.getJointChain()).toBe(nodeChain);
      expect(f.robot.getOpwAdapter()).not.toBe(first);
      expect(f.robot.getPieperJointChain()!.tcpLocalOffset).toEqual(nodeChain!.tcpLocalOffset);
    } finally { f.doc.dispose(); }
  });

  it('ReverseDirection edit, undo and redo derive a fresh chain and adapter with the new sign', async () => {
    const f = fixture();
    try {
      const home = measured(f.robot), path = NodeRegistry.computeNodePath(f.axes[1].node);
      await f.doc.setField(path, 'Drive', 'ReverseDirection', true, false);
      const edited = measured(f.robot);
      expect(edited.chain).not.toBe(home.chain); expect(edited.adapter).not.toBe(home.adapter);
      expect(edited.adapter.sign[1]).toBe(-home.adapter.sign[1]);
      await f.doc.undo();
      const undone = measured(f.robot);
      expect(undone.adapter).not.toBe(edited.adapter); expect(undone.adapter.sign[1]).toBe(home.adapter.sign[1]);
      await f.doc.redo();
      const redone = measured(f.robot);
      expect(redone.adapter).not.toBe(undone.adapter); expect(redone.adapter.sign[1]).toBe(edited.adapter.sign[1]);
    } finally { f.doc.dispose(); }
  });

  for (const target of ['axis pivot', 'static intermediate', 'TCP'] as const) {
    it(`${target} transform invalidates on apply, undo and redo`, async () => {
      const f = fixture();
      try {
        const node = target === 'axis pivot' ? f.axes[3].node : target === 'TCP' ? f.tcp : f.spacer;
        const prev = { position: node.position.toArray(), quaternion: node.quaternion.toArray(), scale: node.scale.toArray() };
        const next = { ...prev, position: [prev.position[0] + .005, prev.position[1], prev.position[2]] as [number, number, number] };
        const home = measured(f.robot);
        f.doc.transformNode(NodeRegistry.computeNodePath(node), next, prev);
        await f.doc.whenIdle();
        const edited = measured(f.robot);
        expect(edited.chain).not.toBe(home.chain); expect(edited.adapter).not.toBe(home.adapter);
        await f.doc.undo();
        const undone = measured(f.robot);
        expect(undone.adapter).not.toBe(edited.adapter);
        expect(Array.from(undone.chain!.axisHomePos)).toEqual(Array.from(home.chain!.axisHomePos));
        expect(undone.chain!.tcpLocalOffset).toEqual(home.chain!.tcpLocalOffset);
        await f.doc.redo();
        const redone = measured(f.robot);
        expect(redone.adapter).not.toBe(undone.adapter);
        expect(Array.from(redone.chain!.axisHomePos)).toEqual(Array.from(edited.chain!.axisHomePos));
        expect(redone.chain!.tcpLocalOffset).toEqual(edited.chain!.tcpLocalOffset);
      } finally { f.doc.dispose(); }
    });
  }

  it('scene/placement field reapply invalidates limits even without an inspector event', () => {
    const f = fixture();
    try {
      const before = measured(f.robot), drive = f.axes[0];
      drive.node.userData.realvirtual.Drive.UpperLimit = 120;
      reapplySchemaForComponent(f.viewer, NodeRegistry.computeNodePath(drive.node), 'Drive');
      const after = measured(f.robot);
      expect(after.adapter).not.toBe(before.adapter); expect(after.chain!.jointLimits!.upper[0]).toBe(120);
    } finally { f.doc.dispose(); }
  });

  it('RobotIK reapply discards the adapter and stored OPW cache together', () => {
    const f = fixture();
    try {
      const before = measured(f.robot);
      expect(f.robot.getOpwParams()).toBeNull();
      f.robot.node.userData.realvirtual.RobotIK.a1 = .123;
      f.robot.reapplyConfig();
      expect(f.robot.getOpwParams()!.a1).toBe(.123);
      expect(measured(f.robot).adapter).not.toBe(before.adapter);
    } finally { f.doc.dispose(); }
  });
});
