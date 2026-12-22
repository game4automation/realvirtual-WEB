// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { robotAddress, robotComponent, robotInputError } from './robot-path-command-resolution';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { fieldOverrideTargetOf, readOverride } from '../ops/rv-reference-guard';
import { isReleased } from '../rv-release-gate';
import { robotCommandRefusal } from './robot-command-gates';
import { robotDocumentAvailable, robotDocumentWriter } from './robot-document-writer';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import type { CommandContext, CommandDescriptor, CommandImpl } from './rv-command-registry';

interface HomeJointsArgs { robotPath: string; joints?: number[] }

/** The documented clear: an explicit empty list. */
function isClear(args: HomeJointsArgs): boolean {
  return Array.isArray(args?.joints) && args.joints.length === 0;
}

function robotAt(ctx: CommandContext, args: HomeJointsArgs): RVRobotIK | undefined {
  return robotComponent(ctx.viewer.registry, args?.robotPath, 'RobotIK');
}

function homeRefusal(ctx: CommandContext, args: HomeJointsArgs): string | undefined {
  if (!isReleased('robot.homeJoints')) return 'Robot home is in development';
  const robot = robotAt(ctx, args);
  if (!robot) return robotInputError(ctx.viewer.registry, args?.robotPath, 'RobotIK');
  const gate = robotCommandRefusal('author', ctx.viewer) ?? robotPointDocumentRefusal();
  if (gate) return gate;
  if (!robotDocumentAvailable(ctx.viewer)) return 'No saveable document is open';
  // plan-2580 R2-4: an explicit [] clears the home and needs no axes (a robot whose
  // axes do not resolve must stay repairable); every other gate above still applies.
  if (isClear(args)) return undefined;
  const drives = robot.getAxisDrives();
  if (drives.length === 0) return 'This robot has no axes';
  const joints = args.joints === undefined ? drives.map(drive => drive.currentPosition) : args.joints;
  if (!Array.isArray(joints)) return 'joints must be an array of finite numbers';
  if (joints.length !== 0 && joints.length !== drives.length) {
    return `joints must contain exactly ${drives.length} values (one per robot axis), or [] to clear the home`;
  }
  if (!Array.from(joints).every(Number.isFinite)) return 'Every home joint must be a finite number';
  return undefined;
}

const homeJoints: CommandImpl<HomeJointsArgs, unknown> = {
  enabled(ctx, args) {
    const reason = homeRefusal(ctx, args);
    return reason ? { reason } : true;
  },
  resolveArgs(ctx, args) {
    const joints = args?.joints === undefined ? robotAt(ctx, args)?.getAxisDrives().map(drive => drive.currentPosition) : args.joints;
    // Freeze drive units in the recorded macro, including an explicitly empty home.
    return { robotPath: robotAddress(ctx.viewer.registry, args?.robotPath, 'RobotIK'), joints: Array.isArray(joints) ? [...joints] : joints };
  },
  async run(ctx, input) {
    // UI execution also accepts omitted joints; macro preparation calls the same resolver.
    const args = homeJoints.resolveArgs!(ctx, input);
    const reason = homeRefusal(ctx, args);
    if (reason) throw new Error(reason);
    const robot = robotAt(ctx, args)!, writer = robotDocumentWriter(ctx.viewer);
    const nodePath = ctx.viewer.registry?.getPathForNode(robot.node);
    if (!writer || nodePath == null) throw new Error('No saveable document is open');
    const value = [...args.joints!];
    await writer.withTransaction('Set robot home', async () => {
      if (ctx.isCurrent?.() === false || robotAt(ctx, args) !== robot || !writer.isCurrent()) {
        throw new Error('Document or robot changed while setting the home');
      }
      const refusal = homeRefusal(ctx, args);
      if (refusal) throw new Error(refusal);
      const previous = robot.node.userData.realvirtual?.RobotIK?.HomeJoints ?? [];
      const prev = Array.isArray(previous) ? [...previous] : previous;
      // plan-2580: on placed content [] removes this document's override of the home
      // (the op the Inspector's Revert makes) — the library's home applies again. No
      // override = nothing to remove, no history step.
      const placed = isClear(args) ? fieldOverrideTargetOf(robot.node, 'RobotIK', ctx.viewer.currentModelRoot) : null;
      if (!placed) await writer.setField(nodePath, 'RobotIK', 'HomeJoints', value, prev);
      else if (readOverride(placed.referenceNode, placed.address)?.RobotIK?.HomeJoints !== undefined) {
        await writer.unsetField(nodePath, 'RobotIK', 'HomeJoints', prev);
      }
    });
    return { robotPath: args.robotPath, joints: value };
  },
};

export function robotHomeJointsDescriptor(): CommandDescriptor<HomeJointsArgs, unknown> {
  return { id: 'ik.robot.setHomeJoints', label: 'Set robot home', scope: 'none',
    macro: true, readOnly: false, toolClass: 'edit', undoLabel: 'Set robot home',
    available: true, unavailableReason: 'Robot tools unavailable',
    argsSchema: { robotPath: 'string', joints: 'number[]' }, eagerImpl: homeJoints, impl: async () => homeJoints };
}
