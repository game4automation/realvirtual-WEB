// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandContext, CommandImpl } from './rv-command-registry';
import { commandRobot } from './robot-quick-commands';
import { robotInputError } from './robot-path-command-resolution';
import { robotCommandRefusal, robotPreviewFor } from './robot-command-gates';
import { robotMotionRefusal, editorOwnerOf } from '../engine/rv-robot-point-editor';
import { robotMotionDrives } from '../engine/rv-robot-motion-authority';
import { stopRobotManualMotion } from '../engine/rv-robot-manual-motion';
import { beginRobotJog, robotJogOf, robotJogReadiness, robotJogProbe, robotJogFrame, type RobotJogFrame } from '../engine/rv-robot-jog';
import { isDynamicAxis } from '../engine/rv-axis-contract';
import { hoverMenuFor } from './hover-menu-registry';
import { jogGizmoHost } from './jog-gizmo-host';
import { mergeRobotJogSettings, robotJogDefaults, robotJogOptionsRefusal, type RobotJogOptions } from '../engine/rv-robot-jog-settings';

export interface RobotJogArgs extends RobotJogOptions { robotPath: string; on: boolean; frame?: RobotJogFrame }
function refusal(ctx: CommandContext, a: RobotJogArgs): string | undefined {
  const robot = commandRobot(ctx, a?.robotPath);
  if (!robot) return robotInputError(ctx.viewer.registry, a?.robotPath, 'RobotIK');
  if (typeof a.on !== 'boolean') return 'on must be a boolean';
  if (a.frame !== undefined && a.frame !== 'world' && a.frame !== 'tool') return 'frame must be world or tool';
  if (!a.on) return;
  const settings = robotJogOptionsRefusal(a); if (settings) return settings;
  const gate = robotCommandRefusal('motion', ctx.viewer, robot);
  if (gate) return gate;
  const preview = robotPreviewFor(ctx.viewer, robot);
  if (!preview && (!ctx.viewer.currentModelRoot || !ctx.viewer.runtime?.isAttached || ctx.viewer.isSimulationPaused)) return 'Press Play to jog the robot.';
  const session = robotJogOf(robot);
  if (session) return (a.frame && a.frame !== session.frame) || a.stepMm !== undefined || a.stepDeg !== undefined || a.speedPercent !== undefined
    ? undefined : `Jog is active on '${robot.node.name}'`;
  const defaults = robotJogOptionsRefusal(mergeRobotJogSettings(robotJogDefaults(robot), a));
  if (defaults) return defaults;
  const reason = robotMotionRefusal(robot, preview?.ownerOf?.(robot) ?? editorOwnerOf(robot));
  if (reason) return reason;
  const drives = robotMotionDrives(robot);
  if (!drives.length) return 'The robot has no resolved axes';
  const dynamic = drives.find(isDynamicAxis);
  if (dynamic) return `Dynamic physics axis '${dynamic.node.name}' cannot use robot Jog`;
  if (drives.some(d => !Number.isFinite(d.currentPosition))) return 'The robot has a non-finite axis position';
  return robotJogReadiness(robot);
}
export const robotJogCommand: CommandImpl<RobotJogArgs, unknown> = {
  enabled(ctx, a) { const reason = refusal(ctx, a); return reason ? { reason } : true; },
  async run(ctx, a) {
    const viewer = ctx.viewer, registry = viewer.registry, original = commandRobot(ctx, a.robotPath);
    await viewer.features.ensure('robot-quick-program', 'command:ik.robot.jog');
    if (ctx.isCurrent?.() === false || viewer.registry !== registry || commandRobot(ctx, a.robotPath) !== original) throw new Error('Robot changed while loading robot tools');
    const reason = refusal(ctx, a); if (reason) throw new Error(reason);
    const robot = original!;
    const preview = robotPreviewFor(viewer, robot);
    if (preview) {
      const reason = preview.jog(robot, a.on, a.frame, a);
      if (reason) throw new Error(reason);
      return { robotPath: a.robotPath, on: !!robotJogOf(robot), frame: robotJogFrame(robot) };
    }
    const current = robotJogOf(robot);
    if (!a.on) { if (current) stopRobotManualMotion(robot); }
    else if (current) { if (a.frame) current.frame = a.frame; current.configure(a); }
    else {
      const probe = robotJogProbe(robot); if (probe) throw new Error(probe);
      const host = jogGizmoHost(viewer,
        () => viewer.registry === registry && commandRobot(ctx, a.robotPath) === robot
          && robotCommandRefusal('motion', viewer, robot) === null,
        () => hoverMenuFor(viewer).changed());
      const blocked = beginRobotJog(robot, host, registry!.getPathForNode(robot.node)!, a.frame ?? robotJogFrame(robot), a);
      if (blocked) throw new Error(blocked);
    }
    return { robotPath: a.robotPath, on: !!robotJogOf(robot), frame: robotJogFrame(robot) };
  },
};
