// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Lazy command bodies. UI and MCP share these argument-based rules. */
import { robotAddress, robotComponent, robotInputError, resolveBoundPath } from './robot-path-command-resolution';
import { pointCommandRefusal } from './robot-point-refusal';
import type { CommandContext, CommandImpl } from './rv-command-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RVIKTarget } from '../engine/rv-ik-target';
import { getActivePersistenceTarget } from './rv-edit-target';
import { robotCommandRefusal, robotPreviewFor } from './robot-command-gates';
import { pointEditorDocument, editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';
import { robotActivePaths } from '../engine/rv-robot-active-path';
import { robotMotionDrives, robotMotionPaths } from '../engine/rv-robot-motion-authority';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { isDynamicAxis, commandAxisPosition } from '../engine/rv-axis-contract';
import { resolveAxisPositions } from '../engine/rv-axis-angle-utils';
import { beginRobotManualMotion, robotPathMotionRefusal } from '../engine/rv-robot-manual-motion';
import { ExternalProfile, externalProfileLimits, externalProfileRefusal, type ProfileChannel } from '../engine/rv-ik-external-profile';
import { robotTools } from '../engine/rv-robot-tools-port';
import { warnRobotPositionFollowers } from '../engine/rv-robot-follower-warning';
import { reportProblem, clearProblem } from './problems-store';
import { teachRobotPoint, resolveTeachArgs, teachRefusal, type TeachArgs } from './robot-teach';
import { robotJogOf } from '../engine/rv-robot-jog';
import { jogOwnedMotionRefusal } from './robot-configuration-commands';

export interface RobotGoToArgs { robotPath: string; targetPath?: string; home?: boolean }
export function commandRobot(ctx: CommandContext, robotPath: string): RVRobotIK | undefined {
  return robotComponent(ctx.viewer.registry, robotPath, 'RobotIK');
}

export function robotRemoveRefusal(ctx: CommandContext, a: { targetPath?: string; pathPath?: string; robotPath?: string; index?: number; keepNode?: boolean }): string | undefined {
  const gate = robotCommandRefusal('remove', ctx.viewer);
  if (gate) return gate;
  const document = a?.keepNode === true || getActivePersistenceTarget() === 'asset' ? pointEditorDocument.refusal() : undefined;
  if (document) return document;
  const registry = ctx.viewer.registry;
  if (!registry) return 'No model is loaded';
  const invalid = (a?.robotPath !== undefined && robotInputError(registry, a.robotPath, 'RobotIK'))
    || (a?.targetPath !== undefined && robotInputError(registry, a.targetPath, 'IKTarget'))
    || (a?.pathPath !== undefined && robotInputError(registry, a.pathPath, 'IKPath'));
  if (invalid) return invalid;
  if (a?.keepNode !== true) return;
  if (a.targetPath) {
    if (a.pathPath !== undefined || a.index !== undefined) return 'Choose exactly one form: {targetPath} or {pathPath, index} with a raw IKPath.Path index. Inspect the path and retry.';
    const target = robotComponent(registry, a.targetPath, 'IKTarget');
    if (!target) return 'targetPath must resolve to an IKTarget';
    const members = registry.getAll<RVIKPath>('IKPath').filter(p => p.instance.targets.includes(target));
    if (members.length !== 1) return 'Pass pathPath and a raw index to remove a point shared by several paths';
    if (a.robotPath && commandRobot(ctx, a.robotPath) !== members[0].instance.robot) return 'The path does not belong to robotPath';
    return;
  }
  const path = a.pathPath && robotComponent(registry, a.pathPath, 'IKPath');
  if (!path) {
    const robot = a.robotPath && commandRobot(ctx, a.robotPath);
    return robot ? robotActivePaths(registry).resolve(robot).reason ?? 'pathPath is required' : 'pathPath must resolve to an IKPath';
  }
  if (a.robotPath && commandRobot(ctx, a.robotPath) !== path.robot) return 'The path does not belong to robotPath';
  const refs = path.node.userData.realvirtual?.IKPath?.Path;
  if (!Array.isArray(refs) || !Number.isInteger(a.index) || a.index! < 0 || a.index! >= refs.length) return 'The point does not belong to the active path';
}

/** Also used by the existing run descriptor: a menu never invents its own refusal. */
export function robotRunRefusal(ctx: CommandContext, a: { pathPath?: string; robotPath?: string; timeoutMs?: number } = {}): string | undefined {
  const registry = ctx.viewer.registry;
  if (a?.robotPath !== undefined) {
    const invalid = robotInputError(registry, a.robotPath, 'RobotIK');
    if (invalid) return invalid;
    if (!a.pathPath && registry) return robotActivePaths(registry).resolve(commandRobot(ctx, a.robotPath)!).reason ?? 'pathPath is required';
  }
  const found = resolveBoundPath(registry, a?.pathPath);
  if ('error' in found) return found.error;
  const path = found.ikPath;
  if (a.robotPath !== undefined && commandRobot(ctx, a.robotPath) !== path.robot) return 'The path does not belong to robotPath';
  const gate = robotCommandRefusal('path-run', ctx.viewer);
  if (gate) return gate;
  if (a.timeoutMs !== undefined && (!Number.isFinite(a.timeoutMs) || a.timeoutMs <= 0 || a.timeoutMs > 590_000)) return 'timeoutMs must be greater than zero and at most 590000. Pass a valid wall-clock limit.';
  if (path.PathIsActive) return 'The path is already running. Stop it with ik.path.stop before starting another run.';
  if (!ctx.viewer.currentModelRoot || !ctx.viewer.runtime?.isAttached || ctx.viewer.isSimulationPaused) return 'The simulation is stopped. Press Play (sim.playPause) before running the path.';
  if (!path.targets.length) return 'The path has no targets. Add a waypoint with ik.target.add before running it.';
  if (!path.axesAvailable) return 'The path has no resolved axes. Use ik.robot.rigDiagnose and repair the rig before running it.';
  return robotPathMotionRefusal(found.robot);
}

function goToPlan(ctx: CommandContext, a: RobotGoToArgs) {
  if (a?.targetPath) { const reason = pointCommandRefusal(ctx.viewer, { targetPath: a.targetPath, need: 'motion' }); if (reason) return { reason }; }
  const robot = commandRobot(ctx, a?.robotPath);
  if (!robot) return { reason: robotInputError(ctx.viewer.registry, a?.robotPath, 'RobotIK')! };
  if ((a.home === true) === (a.targetPath !== undefined)) return { reason: 'Choose targetPath or home:true, and pass robotPath' };
  const gate = robotCommandRefusal('motion', ctx.viewer, robot);
  if (gate) return { reason: gate };
  const preview = robotPreviewFor(ctx.viewer, robot);
  if (!preview && (!ctx.viewer.currentModelRoot || !ctx.viewer.runtime?.isAttached || ctx.viewer.isSimulationPaused)) return { reason: 'Press Play to move the robot.' };
  const jog = a.home ? robotJogOf(robot) : null;
  const blocked = jog ? jogOwnedMotionRefusal(ctx, robot) : robotMotionRefusal(robot, preview?.ownerOf?.(robot) ?? editorOwnerOf(robot));
  if (blocked) return { reason: blocked };
  const joints = robot.getAxisDrives(), drives = robotMotionDrives(robot);
  if (!joints.length) return { reason: 'The robot has no resolved axes' };
  const dynamic = drives.find(isDynamicAxis);
  if (dynamic) return { reason: `Dynamic physics axis '${dynamic.node.name}' cannot use robot goTo` };
  let target: RVIKTarget | undefined;
  if (a.targetPath !== undefined) {
    target = robotComponent(ctx.viewer.registry, a.targetPath, 'IKTarget');
    if (!target || !robot.getPaths().some(p => p.targets.includes(target!))) return { reason: 'targetPath must belong to a path of robotPath' };
    if (!target.hasReplayAngles(joints.length)) return { reason: 'The point has no complete saved AxisPos for this robot' };
  }
  const destinations: number[] = [];
  // Home is the actual StartPosition, including full turns; point replay unwraps like IKPath.
  if (target) {
    if (!resolveAxisPositions(target.AxisPos, joints, destinations)) return { reason: 'The saved AxisPos violates joint limits' };
  } else for (const drive of joints) destinations.push(drive.StartPosition);
  const rail = externalAxisOf(robot);
  if (rail) destinations.push(target ? target.ExternalAxisPos : rail.drive.StartPosition);
  for (let i = 0; i < drives.length; i++) {
    const d = drives[i], value = destinations[i];
    if (!Number.isFinite(value) || !Number.isFinite(d.currentPosition) || (d.UseLimits && (value < d.LowerLimit || value > d.UpperLimit))) return { reason: `Destination of axis '${d.node.name}' violates its limits` };
    if (!jog && value !== d.currentPosition && d.UseAcceleration && (!Number.isFinite(d.Acceleration) || d.Acceleration <= 0
      || (d.SmoothAcceleration && (!Number.isFinite(d.Jerk) || d.Jerk <= 0)))) return { reason: `Acceleration and jerk limits of axis '${d.node.name}' must be positive and finite` };
  }
  const factor = target?.SpeedToTarget ?? 1;
  if (!Number.isFinite(factor) || factor <= 0) return { reason: 'SpeedToTarget must be positive and finite' };
  const channels: ProfileChannel[] = drives.map((d, i) => ({ delta: Math.abs(destinations[i] - d.currentPosition),
    speed: d.TargetSpeed * factor, acceleration: d.UseAcceleration ? d.Acceleration : 0,
    jerk: d.UseAcceleration && d.SmoothAcceleration ? d.Jerk : 0 }));
  const reason = jog ? jog.profileRefusal(destinations) : externalProfileRefusal(channels);
  if (reason) return { reason };
  return { robot, target, drives, destinations, channels, preview, jog };
}

const goTo: CommandImpl<RobotGoToArgs, unknown> = {
  enabled(ctx, a) { const plan = goToPlan(ctx, a); return 'reason' in plan ? { reason: plan.reason! } : true; },
  resolveArgs: (ctx, a) => ({ ...a, robotPath: robotAddress(ctx.viewer.registry, a.robotPath, 'RobotIK'),
    ...(a.targetPath === undefined ? {} : { targetPath: robotAddress(ctx.viewer.registry, a.targetPath, 'IKTarget') }) }),
  async run(ctx, a) {
    const registry = ctx.viewer.registry, original = commandRobot(ctx, a.robotPath);
    await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.robot.goTo');
    if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || commandRobot(ctx, a.robotPath) !== original) throw new Error('Robot changed while loading robot tools');
    const plan = goToPlan(ctx, a);
    if ('reason' in plan) throw new Error(plan.reason);
    const { robot, drives, destinations, target } = plan;
    a = { ...a, robotPath: registry!.getPathForNode(robot.node)!,
      ...(target ? { targetPath: registry!.getPathForNode(target.node)! } : {}) };
    if (plan.jog) {
      const reason = plan.jog.startProfile(destinations); if (reason) throw new Error(reason);
      return { started: true, robotPath: a.robotPath, home: true };
    }
    if (plan.preview) {
      const reason = plan.preview.goTo(robot, destinations);
      if (reason) throw new Error(reason);
      return { started: true, robotPath: a.robotPath, ...(a.home ? { home: true } : { targetPath: a.targetPath }) };
    }
    if (registry) warnRobotPositionFollowers(registry, robot);
    const starts = drives.map(d => d.currentPosition), profile = new ExternalProfile();
    const motion = { kind: 'goTo' as const,
      present() {
        if (ctx.viewer.registry !== registry || commandRobot(ctx, a.robotPath) !== robot) return false;
        for (let i = 0; i < drives.length; i++) if (isDynamicAxis(drives[i])) return false;
        if (!target) return true;
        if (robotComponent(registry, a.targetPath, 'IKTarget') !== target) return false;
        const paths = robotMotionPaths(robot);
        for (let i = 0; i < paths.length; i++) if (paths[i].robot === robot && paths[i].targets.includes(target)) return true;
        return false;
      },
      step(dt: number) {
        const u = profile.step(dt, 1); // plan-2676 D5: nominal; the speed factor is more steps
        for (let i = 0; i < drives.length; i++) {
          const d = drives[i];
          d.positionOverwrite = true;
          commandAxisPosition(d, starts[i] + (destinations[i] - starts[i]) * u, u >= 1);
        }
        if (u >= 1) { ctx.viewer.markRenderDirty(); ctx.viewer.markShadowsDirty?.(); }
        return u >= 1;
      },
      release() { profile.dispose(); clearProblem(`robot-goto-profile:${a.robotPath}`); },
    };
    profile.start(externalProfileLimits(plan.channels));
    const reason = beginRobotManualMotion(robot, motion);
    if (reason) { profile.dispose(); throw new Error(reason); }
    if (profile.degraded) reportProblem({ id: `robot-goto-profile:${a.robotPath}`, severity: 'warning',
      title: 'Smooth robot motion unavailable', detail: 'The existing trapezoid profile is used because the smooth motion provider is unavailable.', code: 'robot-goto-profile', nodePath: a.robotPath });
    if (target) {
      if (robotTools.current) robotTools.current.touched(target.node);
      else robotActivePaths(registry!).touch(registry!, target.node);
    }
    return { started: true, robotPath: a.robotPath, ...(a.home ? { home: true } : { targetPath: a.targetPath }) };
  },
};

const teach: CommandImpl<TeachArgs, unknown> = {
  enabled(ctx, a) { const reason = teachRefusal(ctx, a) ?? pointEditorDocument.refusal(); return reason ? { reason } : true; },
  resolveArgs: resolveTeachArgs,
  run: teachRobotPoint,
};
export const robotQuickCommands = { teach, goTo };
