// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D, Scene } from 'three';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { DriveDirection } from '../../src/core/engine/rv-coordinate-utils';
import { registerExternalAxisLink } from '../../src/core/engine/rv-external-axis-registry';
import '../../src/core/engine/rv-external-axis';

/** Offset wrist outside the UR class; real components, identities and nested drive transforms. */
export function genericRailRig() {
  const root = new Object3D(), registry = new NodeRegistry(), signalStore = new SignalStore();
  const scene = new Scene(), transportManager = new RVTransportManager();
  const node = (parent: Object3D, name: string) => {
    const n = new Object3D(); n.name = name; setNodeId(n, name.toLowerCase()); parent.add(n); return n;
  };
  const railNode = node(root, 'Rail'), robotNode = node(railNode, 'Robot');
  const rail = new RVDrive(railNode); rail.Direction = DriveDirection.LinearX;
  rail.UseLimits = true; rail.LowerLimit = 0; rail.UpperLimit = 3000; rail.initDrive();
  const dirs = [DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationY,
    DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationZ];
  const home = [[0, 0, 0], [0, 0, .3], [0, 0, .5], [0, 0, .4], [.05, 0, .1], [0, 0, .08]];
  let parent = robotNode;
  const joints = dirs.map((dir, i) => {
    const n = node(parent, `J${i + 1}`); n.position.fromArray(home[i]); parent = n;
    const d = new RVDrive(n); d.Direction = dir; d.UseLimits = true; d.LowerLimit = -360; d.UpperLimit = 360;
    d.initDrive(); return d;
  });
  const tcp = node(parent, 'TCP'); tcp.position.z = .1;
  const pathNode = node(root, 'Path'), targetNode = node(pathNode, 'Target');
  setNodeId(root, 'rail-cell'); registry.registerDocument(root); registry.registerScopeNames(root, []);
  const indices = new Map<Object3D, number>(); root.traverse(n => indices.set(n, indices.size));
  registry.setGltfNodeIndices(indices);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const address = (n: Object3D) => registry.getAddressForNode(n)!;
  registry.register('Drive', NodeRegistry.computeNodePath(railNode), rail);
  joints.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
  robotNode.userData.realvirtual = { RobotIK: { WristType: 'NonSpherical',
    Axis: joints.map(d => ({ type: 'ComponentReference', componentType: 'Drive', address: address(d.node) })),
    TCP: { address: address(tcp) }, a1: .05, a2: 0, b: 0, c1: .3, c2: .5, c3: .5, c4: .18,
    ToolOffset: { x: 0, y: 0, z: .1 } } };
  const context = { registry, signalStore, root, scene, transportManager, expectSceneReady: true } as ComponentContext;
  root.updateMatrixWorld(true);
  const robot: RVRobotIK = Object.assign(new RVRobotIK(robotNode), robotNode.userData.realvirtual.RobotIK); robot.init(context);
  registry.register('RobotIK', NodeRegistry.computeNodePath(robotNode), robot);
  targetNode.userData.realvirtual = { IKTarget: { AxisPos: [0, 0, 0, 0, 0, 0], ExternalAxisMode: 'Auto', ExternalAxisPos: 700 } };
  const target: RVIKTarget = Object.assign(new RVIKTarget(targetNode), targetNode.userData.realvirtual.IKTarget); target.init(context);
  registry.register('IKTarget', NodeRegistry.computeNodePath(targetNode), target);
  pathNode.userData.realvirtual = { IKPath: {
    RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: address(robotNode) },
    Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: address(targetNode) }] } };
  const path = new RVIKPath(pathNode); path.init(context);
  registry.register('IKPath', NodeRegistry.computeNodePath(pathNode), path);
  const link = { robot, drive: rail, unusable: null }; registerExternalAxisLink(link);
  return { root, registry, signalStore, scene, transportManager, robot, rail, joints, target, path, link,
    dispose: () => { path.dispose(); robot.dispose(); joints.forEach(d => d.dispose()); rail.dispose(); } };
}
