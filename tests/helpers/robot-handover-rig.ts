// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c: one synthetic robot with a bound Drive_FollowPosition on a real axis, driven in the
 * PRODUCTION tick order (CoreSubsystems: IK path replay -> PRE plugin hooks -> drive loop with real
 * RVDrive.update()), plus the real simulation reset phases (SimulationController._runSimulationResetPhases)
 * on a narrow viewer. Public rig: no PLC/private imports.
 */
import { Object3D, Scene } from 'three';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { ikSolverRegistry } from '../../src/core/engine/rv-ik-solver';
import { RVDriveFollowPosition } from '../../src/core/engine/rv-drive-follow-position';
import { SimulationController } from '../../src/core/viewer/rv-viewer-simulation';
import { pointEditorDocument } from '../../src/core/engine/rv-robot-point-editor';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import type { RVViewer } from '../../src/core/rv-viewer';
import { robotEditorHost } from './robot-point-editor-rig';

export const HANDOVER_DT = 0.01;
/** The point every path target replays (and the fake cobot solver answers). */
export const TARGET_AXES = [1, 2, 3, 4, 5, 6];

export interface HandoverRigOptions {
  /** Second target with Linear interpolation, so the path runs PTP then a real LIN leg. */
  linear?: boolean;
  /** Share a store with a DES runner fixture (restoreFull regressions). */
  signalStore?: SignalStore;
}

export function robotHandoverRig(options: HandoverRigOptions = {}) {
  const scene = new Scene(); scene.name = 'Model';
  const registry = new NodeRegistry(), signalStore = options.signalStore ?? new SignalStore(), reapply = new SignalReapplyRegistry();
  const robotNode = new Object3D(); robotNode.name = 'Robot'; scene.add(robotNode);
  let parent: Object3D = robotNode;
  const drives = Array.from({ length: 6 }, (_, joint) => {
    const node = new Object3D(); node.name = `J${joint}`; node.position.y = .1; parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.TargetSpeed = 10; drive.initDrive();
    return drive;
  });
  // K2 negative case: a gripper drive mounted under the last joint, NOT one of RobotIK.Axis.
  const gripperNode = new Object3D(); gripperNode.name = 'Gripper'; parent.add(gripperNode);
  const gripper = new RVDrive(gripperNode); gripper.Direction = DriveDirection.LinearX; gripper.TargetSpeed = 10; gripper.initDrive();
  const pathNode = new Object3D(); pathNode.name = 'Path'; scene.add(pathNode);
  const targetNodes = [new Object3D(), new Object3D()].slice(0, options.linear ? 2 : 1);
  targetNodes.forEach((n, i) => { n.name = `Target${i}`; n.position.set(.2, .3, .4 + i * .2); scene.add(n); });
  let sequence = 0;
  scene.traverse(node => setNodeId(node, `handover-${sequence++}`));
  registry.registerDocument(scene);
  scene.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const ref = (node: Object3D, type: string) => ({ type: 'ComponentReference', componentType: type, address: registry.getAddressForNode(node)! });
  const context = { scene, root: scene, registry, signalStore, reapply, expectSceneReady: true } as unknown as ComponentContext;
  for (const drive of [...drives, gripper]) registry.register('Drive', NodeRegistry.computeNodePath(drive.node), drive);
  robotNode.userData.realvirtual = { ...robotNode.userData.realvirtual, RobotIK: { Axis: drives.map(d => ref(d.node, 'Drive')),
    a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 } };
  const robot = new RVRobotIK(robotNode); robot.WristType = 'NonSpherical'; robot.init(context);
  registry.register('RobotIK', NodeRegistry.computeNodePath(robot.node), robot);
  const targets = targetNodes.map((n, i) => {
    const target = new RVIKTarget(n); target.AxisPos = [...TARGET_AXES];
    if (i === 1) { target.InterpolationToTarget = 'Linear'; target.LinearSpeedToTarget = 100; target.LinearAcceleration = 200; }
    n.userData.realvirtual = { ...n.userData.realvirtual, IKTarget: { AxisPos: [...TARGET_AXES] } };
    registry.register('IKTarget', NodeRegistry.computeNodePath(n), target);
    return target;
  });
  pathNode.userData.realvirtual = { ...pathNode.userData.realvirtual,
    IKPath: { RobotIK: ref(robot.node, 'RobotIK'), Path: targets.map(t => ref(t.node, 'IKTarget')) } };
  const path = new RVIKPath(pathNode); path.init(context);
  registry.register('IKPath', NodeRegistry.computeNodePath(path.node), path);
  scene.updateMatrixWorld(true);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [{ angles: [...TARGET_AXES], reachable: true }] });
  const host = robotEditorHost(scene, registry);
  pointEditorDocument.refusal = () => undefined;
  const allDrives = [...drives, gripper];
  // The plugin context reads the viewer's drives (simLoop.eachDrive) and IK paths (ikPaths, read-only); the PRE
  // takeover check (K4) reaches them only through the context.
  Object.assign(host.viewer, { drives: allDrives, ikPaths: [path] });
  const followers: RVDriveFollowPosition[] = [];

  /** Bind a follower on `drive` to a REAL signal; `enable` also wires the Enable slot (registered for the Rule-7 replay). */
  function follow(drive: RVDrive, signal: string, value: number, enable?: string): RVDriveFollowPosition {
    if (!signalStore.getPath(signal)) signalStore.register(signal, `Signals/${signal}`, value, 'PLCOutputFloat');
    else signalStore.set(signal, value);
    const follower = new RVDriveFollowPosition(drive.node);
    follower.Position = signalStore.getPath(signal)!;
    if (enable) {
      signalStore.register(enable, `Signals/${enable}`, true, 'PLCOutputBool');
      follower.Enable = signalStore.getPath(enable)!;
    }
    follower.init(context);
    // Registered like the scene loader does, so registry scans (the robot-follower-handover warning) see it.
    registry.register('Drive_FollowPosition', NodeRegistry.computeNodePath(drive.node), follower);
    followers.push(follower);
    return follower;
  }

  /** One fixed step in production order: IK path replay (early), PRE hooks (manual motion, PLC scan = `scan`),
   *  drive loop. */
  function tick(dt = HANDOVER_DT, scan?: () => void): void {
    path.fixedUpdate(dt);
    host.tick(dt);
    scan?.();
    for (const drive of allDrives) drive.update(dt);
  }

  /** The complete viewer reset sequence: simulation-reset (manual stop), Drive.reset(), the DES branch's path
   *  reset AFTER the drive reset, executor reset, simulation-start, the Rule-7 replay. */
  function resetSimulation(onStart?: () => void): void {
    const events = host.viewer as unknown as { on(type: string, cb: () => void): () => void };
    const off = onStart ? events.on('simulation-start', onStart) : null;
    const viewer = {
      emit: (type: string, payload?: unknown) => host.emit(type, payload),
      _simTime: 1, signalStore, blockageWatch: { reset() {} },
      drives: allDrives, chainManager: { resetAll() {} }, ribbonManager: { resetAll() {} },
      transportManager: null, logicEngine: null,
      _kernel: { mode: 'des', activeExecutor: { reset() {} } },
      playback: null, ikPaths: [path], replayRecordings: [], sceneButtonManager: { resetAll() {} },
      inViewerReset: false, statisticsManager: { resetAll() {} }, signalReapply: reapply, scene,
    };
    try { new SimulationController(viewer as unknown as RVViewer)._runSimulationResetPhases(); }
    finally { off?.(); }
  }

  /** Run until the path ends (finished or cancelled), bounded. */
  function runPath(maxTicks = 5000): void {
    for (let i = 0; i < maxTicks && path.PathIsActive; i++) tick();
    if (path.PathIsActive) throw new Error('IK path did not end');
  }

  return { ...host, scene, registry, signalStore, reapply, robot, drives, gripper, allDrives, path, targets, followers,
    follow, tick, resetSimulation, runPath,
    dispose() {
      for (const f of followers.splice(0)) f.dispose();
      host.dispose(); path.dispose(); robot.dispose();
      ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
    },
  };
}
export type RobotHandoverRig = ReturnType<typeof robotHandoverRig>;
