// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Test rig of plan-2397 Phase 2: a RobotIK with six rotary joints standing on a rail drive, one IKPath with the
 * given waypoints (AxisPos + rail value), and a registered ExternalAxis link. Shared by the public replay tests
 * and the private tests that run the same paths against the real smooth-motion core.
 */
import { Object3D } from 'three';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { NodeRegistry, type ComponentRef } from '../../src/core/engine/rv-node-registry';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { RVIKPath, type IKPathRunEvent } from '../../src/core/engine/rv-ik-path';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { registerExternalAxisLink } from '../../src/core/engine/rv-external-axis-registry';
// The lazy feature body installs the hooks (segment driver, solve, authoring) exactly like the feature loader does.
import '../../src/core/engine/rv-external-axis';


export interface JointCfg { speed: number; accel: number; useAccel: boolean; smooth?: boolean; jerk?: number }
export interface Rig {
  path: RVIKPath; joints: RVDrive[]; rail: RVDrive; events: IKPathRunEvent[];
  tick: (dt: number) => void; run: (maxTicks?: number, dt?: number) => number;
  registry: NodeRegistry; railNode: Object3D; robotNode: Object3D; context: ComponentContext;
}

export function externalAxisRobotRef(rig: Rig): ComponentRef {
  return { type: 'ComponentReference', address: rig.registry.getAddressForNode(rig.robotNode)!, componentType: 'realvirtual.RobotIK' };
}

function drive(node: Object3D, dir: DriveDirection, c: JointCfg): RVDrive {
  const d = new RVDrive(node);
  d.Direction = dir; d.StartPosition = 0; d.TargetSpeed = c.speed; d.Acceleration = c.accel;
  d.UseAcceleration = c.useAccel; d.SmoothAcceleration = !!c.smooth; if (c.jerk) d.Jerk = c.jerk;
  d.UseLimits = false;
  d.initDrive();
  return d;
}

/** One RobotIK with six rotary joints on a rail drive; one IKPath with the given waypoints (AxisPos + rail value). */
export function buildRig(joint: JointCfg[], rail: JointCfg & { lower?: number; upper?: number },
  waypoints: Array<{ axisPos: number[]; railMm: number; speed?: number }>, withLink = true): Rig {
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const robotNode = new Object3D(); robotNode.name = 'Robot'; setNodeId(robotNode, 'robot');
  const railNode = new Object3D(); railNode.name = 'Rail'; setNodeId(railNode, 'rail'); railNode.add(robotNode);
  registry.registerDocument(railNode); registry.registerNode('Rail', railNode);
  const ref = (node: Object3D, path: string, type: string): ComponentRef => {
    registry.registerNode(path, node);
    registry.registerNodeId(node);
    return { type: 'ComponentReference', address: registry.getAddressForNode(node)!, componentType: `realvirtual.${type}` };
  };
  const joints: RVDrive[] = [];
  const axisRefs: ComponentRef[] = [];
  joint.forEach((c, i) => {
    const p = `Robot/a${i}`;
    const node = new Object3D(); node.name = `a${i}`; setNodeId(node, `joint-${i}`); robotNode.add(node);
    const d = drive(node, DriveDirection.RotationZ, c);
    registry.register('Drive', p, d); joints.push(d); axisRefs.push(ref(node, p, 'Drive'));
  });
  const railDrive = drive(railNode, DriveDirection.LinearX, rail);
  if (rail.lower !== undefined) { railDrive.UseLimits = true; railDrive.LowerLimit = rail.lower; railDrive.UpperLimit = rail.upper ?? 3000; }
  registry.register('Drive', 'Rail', railDrive);

  robotNode.userData.realvirtual.RobotIK = { Axis: axisRefs };
  const robot = new RVRobotIK(robotNode);
  robot.init({ registry, signalStore: store, scene: new Object3D() as never, root: robotNode } as unknown as ComponentContext);
  registry.registerNode('Robot', robotNode);
  registry.register('RobotIK', 'Robot', robot);

  const pathNode = new Object3D(); pathNode.name = 'Path'; setNodeId(pathNode, 'path'); robotNode.add(pathNode);
  registry.registerNode('Robot/Path', pathNode); registry.registerNodeId(pathNode);
  const targetRefs: ComponentRef[] = [];
  waypoints.forEach((w, idx) => {
    const tp = `Robot/Path/T${idx}`;
    const tn = new Object3D(); tn.name = `T${idx}`; setNodeId(tn, `target-${idx}`); pathNode.add(tn);
    const t = new RVIKTarget(tn);
    t.AxisPos = w.axisPos; t.ExternalAxisPos = w.railMm; t.SpeedToTarget = w.speed ?? 1;
    t.init({ registry, signalStore: store } as unknown as ComponentContext);
    registry.register('IKTarget', tp, t); targetRefs.push(ref(tn, tp, 'IKTarget'));
  });
  pathNode.userData.realvirtual.IKPath = { Path: targetRefs };
  const path = new RVIKPath(pathNode);
  path.init({ registry, signalStore: store, scene: new Object3D() as never, transportManager: new RVTransportManager(), root: robotNode } as ComponentContext);
  registry.register('IKPath', 'Robot/Path', path);
  if (withLink) registerExternalAxisLink({ robot, drive: railDrive, unusable: null });
  const events: IKPathRunEvent[] = [];
  path.addRunListener((e) => events.push(e));
  const all = [...joints, railDrive];
  const tick = (dt: number) => { path.fixedUpdate(dt); for (const d of all) d.update(dt); };
  const run = (maxTicks = 20000, dt = 0.01): number => {
    let n = 0;
    while (n < maxTicks && !path.PathIsFinished) { tick(dt); n++; }
    return n;
  };
  const context = { registry, signalStore: store, scene: new Object3D() as never, root: robotNode } as unknown as ComponentContext;
  return { path, joints, rail: railDrive, events, tick, run, registry, railNode, robotNode, context };
}

export const STD: JointCfg = { speed: 90, accel: 100, useAccel: false };
export const RAIL: JointCfg & { lower: number; upper: number } = { speed: 500, accel: 100, useAccel: false, lower: 0, upper: 3000 };
export const SIX = (c: JointCfg = STD): JointCfg[] => [c, c, c, c, c, c];
