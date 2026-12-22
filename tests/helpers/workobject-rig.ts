// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Euler, Matrix4, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { vi, type MockInstance } from 'vitest';
import { buildRig, RAIL, SIX, type Rig } from './external-axis-rig';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { DriveDirection, directionToGltfAxis } from '../../src/core/engine/rv-coordinate-utils';
import type { RVDrive } from '../../src/core/engine/rv-drive';
import type { SerialChainParams } from '../../src/core/engine/rv-ik-solver';
import { coupledPathPort, WORKOBJECT_INPUTS } from '../../src/core/engine/rv-ik-path-workobject';
import { robotTools } from '../../src/core/engine/rv-robot-tools-port';
import type { RobotTools } from '../../src/core/engine/rv-robot-tools-types';
import { createSignalWriter, type SignalStore, type SignalWriter } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { chainToPose } from '../../src/core/engine/rv-robot-pose';
import { refreshWorldMatrix } from '../../src/core/engine/rv-world-matrix';
import { computeExternalAxisFrame } from '../../src/core/engine/rv-external-axis-frame';
import { externalAxisOf } from '../../src/core/engine/rv-external-axis-link';
import * as authoring from '../../src/core/engine/rv-ik-authoring';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { resetSlotAuthority } from '../../src/core/engine/rv-slot-authority';
import { releaseAllAxes } from '../../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../../src/core/engine/rv-external-axis-registry';
import { invalidateRobotAuthority } from '../../src/core/engine/rv-robot-motion-authority';

export interface WorkObjectRig extends Omit<Rig, 'events'> {
  scene: Scene;
  placement: Object3D;
  nested: Object3D;
  robot: RVRobotIK;
  chain: SerialChainParams;
  control: { reject: boolean; bias: number; solves: number };
  events: EventEmitter<ViewerEvents>;
  reapply: SignalReapplyRegistry;
  all: RVDrive[];
  store: SignalStore;
  prefix: string;
  writer: SignalWriter;
  set: (field: string, value: number | boolean) => void;
  pose: (matrix: Matrix4) => void;
  tick: (dt?: number) => void;
  until: (condition: () => boolean, max?: number) => void;
  runEvents: Rig['events'];
  bool: (field: string) => boolean;
}

const rigs: WorkObjectRig[] = [];
const controls = new WeakMap<RVRobotIK, { reject: boolean; bias: number; solves: number }>();
let previousPort: RobotTools | undefined;

/** The only numerical double: Cartesian PPP/RRR IK. Real FK, drives, slots,
 * authority, lifecycle and coupled sequencer remain under test.
 */
export function installWorkObjectRig(): void {
  installWorkObjectRigInternal();
}

export function installWorkObjectRigWithSolver(solver: MockInstance<typeof authoring.solveRobotToWorldPose>): void {
  installWorkObjectRigInternal(solver);
}

function installWorkObjectRigInternal(solver?: MockInstance<typeof authoring.solveRobotToWorldPose>): void {
  previousPort = robotTools.current;
  robotTools.current = { ...previousPort, coupled: coupledPathPort,
    pathStart: () => undefined, pathReset: () => {}, invalidate: invalidateRobotAuthority, removed: () => {} } as RobotTools;
  resetSlotAuthority(); releaseAllAxes(); resetExternalAxisLinks(); invalidateRobotAuthority();
  (solver ?? vi.spyOn(authoring, 'solveRobotToWorldPose')).mockImplementation((robot, target, _seed, _index, options) => {
    const control = controls.get(robot)!; control.solves++;
    refreshWorldMatrix(robot.node);
    let base = robot.node.matrixWorld.clone();
    const link = externalAxisOf(robot);
    if (link) {
      const f = computeExternalAxisFrame(link)!;
      base = f.f0World.clone().multiply(new Matrix4().makeTranslation(
        f.direction[0] * f.unitsPerMm * (options?.external?.valueMm ?? 0),
        f.direction[1] * f.unitsPerMm * (options?.external?.valueMm ?? 0),
        f.direction[2] * f.unitsPerMm * (options?.external?.valueMm ?? 0)));
    }
    const local = base.invert().multiply(target), p = new Vector3(), q = new Quaternion();
    local.decompose(p, q, new Vector3());
    const e = new Euler().setFromQuaternion(q, 'XYZ');
    const angles = [-p.x * 1000 + control.bias, p.y * 1000, p.z * 1000,
      e.x * 180 / Math.PI, -e.y * 180 / Math.PI, -e.z * 180 / Math.PI];
    return { reachable: !control.reject, angles: control.reject ? null : angles,
      solutions: control.reject ? [] : [angles], selectedIndex: control.reject ? -1 : 0,
      solveFrame: 'chain', tier: 'pro', solver: 'chain', limitRejected: 0, limitRejectedAxes: [],
      refusal: control.reject ? 'test workspace' : null, refusalCode: null, externalAxisMm: options?.external?.valueMm };
  });
}
export function disposeWorkObjectRigs(): void {
  rigs.splice(0).reverse().forEach(rig => { rig.path.dispose(); rig.robot.dispose(); rig.all.forEach(d => d.dispose()); });
  robotTools.current = previousPort;
  vi.restoreAllMocks(); resetSlotAuthority(); releaseAllAxes(); resetExternalAxisLinks(); invalidateRobotAuthority();
}

export function workobjectRig(options: { points?: number[]; rail?: boolean; prefix?: string; direct?: boolean; uncoupled?: boolean; latePort?: boolean } = {}): WorkObjectRig {
  const h = (() => {
    const port = robotTools.current;
    if (options.latePort) robotTools.current = undefined;
    try {
      return buildRig(SIX({ speed: 1000, accel: 2000, useAccel: false }), { ...RAIL, lower: -3000 },
        (options.points ?? [20, 100]).map(x => ({ axisPos: [-x, 0, 0, 0, 0, 0], railMm: 0 })), options.rail ?? false);
    } finally { robotTools.current = port; }
  })();
  const robot = h.path.robot!, scene = new Scene(), placement = new Object3D(), nested = new Object3D();
  scene.add(placement); placement.add(nested); nested.add(h.railNode, h.path.node);
  const dirs = [DriveDirection.LinearX, DriveDirection.LinearY, DriveDirection.LinearZ,
    DriveDirection.RotationX, DriveDirection.RotationY, DriveDirection.RotationZ];
  const axisDir = new Float64Array(18);
  let parent = h.robotNode;
  h.joints.forEach((d, i) => {
    d.Direction = dirs[i]; parent.add(d.node); d.initDrive();
    directionToGltfAxis(dirs[i]).toArray(axisDir, i * 3); parent = d.node;
  });
  const chain: SerialChainParams = { axisCount: 6, axisKind: Uint8Array.of(1, 1, 1, 0, 0, 0),
    linearChainUnitsPerMm: Float64Array.of(0.001, 0.001, 0.001, 0, 0, 0),
    axisHomePos: new Float64Array(18), axisHomeRot: Float64Array.from(Array.from({ length: 6 }, () => [0, 0, 0, 1]).flat()),
    axisDir, tcpLocalOffset: [0, 0, 0], tcpLocalRot: [0, 0, 0, 1] };
  robot.WristType = 'NonSpherical';
  vi.spyOn(robot, 'getJointChain').mockReturnValue(chain);
  vi.spyOn(robot, 'getTcpNode').mockReturnValue(h.joints[5].node);
  const control = { reject: false, bias: 0, solves: 0 }; controls.set(robot, control);
  const prefix = options.prefix ?? 'Cell/Follower';
  h.registry.registerNode(prefix, h.path.node);
  h.path.node.name = 'Follower';
  h.path.node.userData.realvirtual.IKPath.RobotIK = { type: 'ComponentReference', address: h.registry.getAddressForNode(h.robotNode)!, componentType: 'RobotIK' };
  h.path.targets.forEach((target, index) => {
    h.path.node.add(target.node); target.node.position.set((options.points ?? [20, 100])[index] / 1000, 0, 0);
    target.InterpolationToTarget = 'Linear'; target.LinearSpeedToTarget = 200; target.LinearAcceleration = 1000;
  });
  const store = h.context.signalStore, events = new EventEmitter<ViewerEvents>(), reapply = new SignalReapplyRegistry();
  const writer = createSignalWriter(store, `test:plc:${prefix}`, 'interface');
  for (const field of WORKOBJECT_INPUTS) {
    const addr = `${prefix}/${field}`;
    store.register(addr, addr, field === 'WorkObjectValid' ? true : 0, field === 'WorkObjectValid' ? 'PLCOutputBool' : 'PLCOutputFloat');
    h.path[field] = options.direct || options.uncoupled ? null : addr;
  }
  for (const field of ['TrackFault', 'InSync', 'SignalHold', 'SignalStart', 'SignalEnded', 'SignalIsStarted'] as const) {
    const addr = `${prefix}/${field}`;
    store.register(addr, addr, false, ['SignalHold', 'SignalStart'].includes(field) ? 'PLCOutputBool' : 'PLCInputBool');
    h.path[field] = addr;
  }
  const context = { ...h.context, scene, root: placement, events, reapply } as ComponentContext;
  coupledPathPort.reset(h.path, true);
  const port = robotTools.current;
  if (options.latePort) robotTools.current = undefined;
  try { h.path.init(context); } finally { robotTools.current = port; }
  scene.updateMatrixWorld(true);
  const all = options.rail ? [...h.joints, h.rail] : h.joints;
  const set = (field: string, value: number | boolean) => writer.setByPath(`${prefix}/${field}`, value);
  const pose = (matrix: Matrix4) => {
    const p = new Vector3(), q = new Quaternion(); matrix.decompose(p, q, new Vector3());
    const values = chainToPose(p.toArray(), q.toArray());
    WORKOBJECT_INPUTS.slice(0, 6).forEach((field, i) => set(field, values[i]));
    set('WorkObjectValid', true);
  };
  const tick = (dt = 0.01) => { h.path.fixedUpdate(dt); all.forEach(d => d.update(dt)); coupledPathPort.step(h.path, dt); };
  const until = (condition: () => boolean, max = 2000) => { for (let i = 0; i < max && !condition(); i++) tick(); };
  const result = { ...h, scene, placement, nested, robot, chain, control, events, reapply,
    all, store, prefix, writer, context, set, pose, tick, until, runEvents: h.events,
    bool: (field: string) => store.getBoolByPath(`${prefix}/${field}`) };
  rigs.push(result); return result;
}
