// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Quaternion, Vector3 } from 'three';
import { newNodeId } from '../engine/rv-node-id';
import type { CommandContext } from './rv-command-registry';
import { CommandError } from './rv-command-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKPath } from '../engine/rv-ik-path';
import { robotAddress, robotComponent, robotInput, robotInputError, robotParentInput } from './robot-path-command-resolution';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { robotActivePaths } from '../engine/rv-robot-active-path';
import { editorOwnerOf, pointEditorDocument, robotMotionDrives } from '../engine/rv-robot-point-editor';
import { axisOwner, axisOwnerLabel } from '../engine/rv-axis-ownership';
import { currentRobotToolWorld } from '../engine/rv-robot-tool-pose';
import { robotTools } from '../engine/rv-robot-tools-port';
import { robotDocumentAvailable, robotDocumentWriter } from './robot-document-writer';
import { robotCommandRefusal } from './robot-command-gates';
import type { PlcDrivenRobot } from '../engine/rv-robot-tools-types';
import { nextRobotProgramName, robotProgramParent, uniqueName } from './robot-program-target';

export interface TeachPose { world: number[]; axisPos: number[]; externalAxisPos?: number }
/** Additional fields are resolved-only macro values, never hidden selection fallbacks. */
export interface TeachArgs {
  robotPath: string; pathPath?: string;
  createPath?: boolean; parentPath?: string; pathNodeId?: string; pointNodeId?: string; pathName?: string; pointName?: string; pose?: TeachPose;
}
function robotAt(ctx: CommandContext, a: TeachArgs): RVRobotIK | undefined {
  return robotComponent(ctx.viewer.registry, a?.robotPath, 'RobotIK');
}
export function currentPose(robot: RVRobotIK): TeachPose | undefined {
  const axes = robot.getAxisDrives();
  if (!axes.length) return;
  const world = currentRobotToolWorld(robot);
  if (!world) return;
  const rail = externalAxisOf(robot);
  return { world: world.toArray(), axisPos: axes.map(d => d.currentPosition),
    ...(rail ? { externalAxisPos: rail.drive.currentPosition } : {}) };
}

/** The one refusal text for teaching at a robot a MotionGroup drives (menu and `web_execute`). */
export function plcDrivenTeachRefusal(plc: PlcDrivenRobot): string {
  return `Driven by PLC (MotionGroup '${plc.groupName}', program '${plc.programName ?? 'unbound'}'): points come with plan-2404`;
}

/** Use the same descriptive holder as jog and the drive inspector, including a claimed external axis.
 *  The robot's own point-editor session is not a foreign holder: selecting the robot (or its new path)
 *  claims the axes for posing, and teach only reads the current pose into the same document. */
function claimedTeachRefusal(robot: RVRobotIK): string | undefined {
  const editor = editorOwnerOf(robot);
  for (const drive of robotMotionDrives(robot)) {
    if (editor !== undefined && axisOwner(drive) === editor) continue;
    const label = axisOwnerLabel(drive);
    if (label !== null) return `Axis '${drive.name || drive.node.name}' is claimed by '${label}'`;
  }
  return undefined;
}

export function teachRefusal(ctx: CommandContext, a: TeachArgs): string | undefined {
  const robot = robotAt(ctx, a), registry = ctx.viewer.registry;
  if (!robot || !registry) return robotInputError(registry, a?.robotPath, 'RobotIK');
  const claimed = claimedTeachRefusal(robot);
  if (claimed) return claimed;
  // plan-2524: a PLC-driven robot refuses teaching everywhere, before the editor gate (plan-2520).
  const plc = robotTools.group?.configuredFor?.(robot, registry);
  if (plc) return plcDrivenTeachRefusal(plc);
  const gate = robotCommandRefusal('teach', ctx.viewer);
  if (gate) return gate;
  const document = pointEditorDocument.refusal();
  if (document) return document;
  if (!robotDocumentAvailable(ctx.viewer)) return 'No saveable document is open';
  if (robot.externalAxisDeclared() && !externalAxisOf(robot)) return robot.externalAxisRefusal() ?? 'External axis is unresolved';
  if (a.parentPath !== undefined) {
    const parent = robotParentInput(registry, a.parentPath);
    if ('error' in parent) return parent.error;
  }
  const path = a.pathPath === undefined ? undefined : robotComponent(registry, a.pathPath, 'IKPath');
  if (!a.createPath && a.pathPath !== undefined && !path) return robotInputError(registry, a.pathPath, 'IKPath');
  if (a?.pathPath && !a.createPath && (!path || path.robot !== robot)) return 'pathPath must belong to robotPath';
  const active = !a.pathPath && robotActivePaths(registry).resolve(robot);
  if (!a.createPath && active && !active.path && robot.getPaths().length) return active.reason;
  if (path && !a.createPath) {
    const reason = refuseAddInPlacedContent(registry, registry.getPathForNode(path.node)!);
    if (reason) return reason;
  }
  if (!robot.getAxisDrives().length) return 'The robot has no resolved axes';
  return undefined;
}

export function resolveTeachArgs(ctx: CommandContext, a: TeachArgs): TeachArgs {
  const reason = teachRefusal(ctx, a);
  if (reason) throw new Error(reason);
  const registry = ctx.viewer.registry!, robot = robotAt(ctx, a)!;
  const robotPath = robotAddress(registry, a.robotPath, 'RobotIK');
  if (a.pose) {
    const parent = robotParentInput(registry, a.parentPath);
    if ('error' in parent) throw new Error(parent.error);
    return { ...a, robotPath, pointNodeId: a.pointNodeId ?? newNodeId(),
      ...(a.createPath ? { pathNodeId: a.pathNodeId ?? newNodeId() } : {}), parentPath: parent.address,
      pathPath: a.createPath ? undefined : robotAddress(registry, a.pathPath, 'IKPath') };
  }
  const selected = a.createPath ? undefined : a.pathPath ? robotComponent(registry, a.pathPath, 'IKPath') : robotActivePaths(registry).resolve(robot).path;
  // An asset-owned program on a placed robot continues in a new project program.
  const path = selected && !refuseAddInPlacedContent(registry, registry.getPathForNode(selected.node)!) ? selected : undefined;
  // A placed robot's new program belongs to the project, never inside the asset.
  const { parent } = robotProgramParent(registry, robot);
  const pathName = path?.node.name ?? nextRobotProgramName(parent);
  const parentPath = registry.getAddressForNode(parent), pathPath = path && registry.getAddressForNode(path.node);
  if (!parentPath || (path && !pathPath)) throw new Error('The program destination has no address');
  const pose = currentPose(robot);
  if (!pose || pose.world.some(n => !Number.isFinite(n)) || pose.axisPos.some(n => !Number.isFinite(n))) throw new Error('The current robot pose is unavailable');
  return { robotPath, ...(pathPath ? { pathPath } : { pathNodeId: newNodeId() }), pointNodeId: newNodeId(), createPath: !path, parentPath, pathName,
    pointName: uniqueName(path?.node, `Point${(path?.targets.length ?? 0) + 1}`), pose };
}

/** One transaction, including creation, read-back and membership; throws to roll everything back. */
export async function teachRobotPoint(ctx: CommandContext, input: TeachArgs): Promise<unknown> {
  const registry = ctx.viewer.registry, robot = robotAt(ctx, input), writer = robotDocumentWriter(ctx.viewer);
  await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.robot.teach');
  const reason = teachRefusal(ctx, input);
  if (reason) throw new Error(reason);
  const prepared = resolveTeachArgs(ctx, input);
  if (!registry || !robot || !writer || !prepared.pose || !prepared.pointName) throw new Error('Teach arguments are incomplete');
  const parent = robotParentInput(registry, prepared.parentPath);
  if ('error' in parent) throw new Error(parent.error);
  const existing = prepared.createPath ? undefined : robotInput(registry, prepared.pathPath, 'IKPath');
  if (existing && 'error' in existing) throw new Error(existing.error);
  const a = { ...prepared, robotPath: registry.getPathForNode(robot.node)!, parentPath: parent.path,
    pathPath: existing ? existing.path : `${parent.path}/${prepared.pathName}` };
  const pose = prepared.pose;
  if (!Array.isArray(pose.world) || pose.world.length !== 16 || pose.world.some(n => !Number.isFinite(n))
    || !Array.isArray(pose.axisPos) || pose.axisPos.length !== robot.getAxisDrives().length || pose.axisPos.some(n => !Number.isFinite(n))
    || (externalAxisOf(robot) && !Number.isFinite(pose.externalAxisPos))) throw new Error('The resolved robot pose is invalid');
  const assertCurrent = () => {
    if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || robotAt(ctx, a) !== robot || !writer.isCurrent()) throw new Error('Document or robot changed while teaching');
    const claimed = claimedTeachRefusal(robot);
    if (claimed) throw new Error(claimed);
    // A MotionGroup bound to the robot while the teach awaits its ops refuses it, too (rolls back).
    const plc = robotTools.group?.configuredFor?.(robot, registry);
    if (plc) throw new Error(plcDrivenTeachRefusal(plc));
    const refusal = pointEditorDocument.refusal();
    if (refusal) throw new Error(refusal);
  };
  let taught: RVIKPath | undefined;
  await writer.withTransaction('Teach robot point', async () => {
    assertCurrent();
    if (a.createPath) {
      const address = registry.getAddressForNode(robot.node);
      if (!address || !a.parentPath && a.parentPath !== '' || !a.pathName || registry.getNode(a.pathPath!)) throw new Error('The program destination is unavailable or already exists');
      await writer.createNode({ parentPath: a.parentPath!, name: a.pathName,
        position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        components: { IKPath: { RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address },
          Path: [], StartPath: false, DrawPath: true, DrawTargets: true, LoopPath: false, SpeedOverride: 1 } } }, { nodeId: a.pathNodeId! });
      assertCurrent();
    }
    const path = robotComponent(registry, a.pathPath, 'IKPath');
    if (!path || path.robot !== robot) throw new Error('The program could not be bound to this robot');
    if (path.node.matrixWorldAutoUpdate) path.node.updateWorldMatrix(true, false);
    const local = new Matrix4().copy(path.node.matrixWorld).invert().multiply(new Matrix4().fromArray(pose.world));
    const position = new Vector3(), quaternion = new Quaternion(), scale = new Vector3();
    local.decompose(position, quaternion, scale);
    if (![...position.toArray(), ...quaternion.toArray(), ...scale.toArray()].every(Number.isFinite)) throw new Error('The point cannot be expressed in the program frame');
    const targetPath = `${a.pathPath}/${a.pointName}`;
    if (registry.getNode(targetPath)) throw new Error('The point destination already exists');
    try {
      await writer.createNode({ parentPath: a.pathPath!, name: a.pointName!,
        position: position.toArray(), quaternion: quaternion.toArray(), scale: scale.toArray(),
        components: { IKTarget: { AxisPos: [...pose.axisPos], InterpolationToTarget: 'PointToPoint',
          ...(externalAxisOf(robot) ? { ExternalAxisMode: 'Fixed', ExternalAxisPos: pose.externalAxisPos } : {}) } } }, { nodeId: a.pointNodeId! });
    } catch {
      throw new CommandError('The taught point could not be created', { code: 'robot-teach-point-create' }, 'disabled');
    }
    assertCurrent();
    const target = robotComponent(registry, targetPath, 'IKTarget'), address = target && registry.getAddressForNode(target.node);
    // Scene executors log a refused add instead of propagating its exception.
    // Verify the live result and abort the transaction with a named command error.
    if (!target || !address) throw new CommandError('The taught point could not be created', { code: 'robot-teach-point-create' }, 'disabled');
    const prev = path.node.userData.realvirtual?.IKPath?.Path ?? [];
    await writer.setField(a.pathPath!, 'IKPath', 'Path',
      [...prev, { type: 'ComponentReference', componentType: 'IKTarget', address }], prev);
    assertCurrent();
    path.rebuildTargets(registry);
    if (!path.targets.includes(target)) throw new Error('The taught point could not be appended to the program');
    taught = path;
  });
  if (taught) {
    if (robotTools.current) robotTools.current.touched(taught.node);
    else robotActivePaths(registry).used(taught);
  }
  ctx.viewer.markRenderDirty();
  return { robotPath: a.robotPath, pathPath: a.pathPath, targetPath: `${a.pathPath}/${a.pointName}`, createdPath: a.createPath === true,
    created: [...(a.createPath ? [a.pathPath] : []), `${a.pathPath}/${a.pointName}`] };
}
