// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandContext, CommandImpl } from './rv-command-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotCommandRefusal, robotPreviewFor } from './robot-command-gates';
import { robotJogOf, robotJogStaleConfigurationsRefusal } from '../engine/rv-robot-jog';
import { robotPathMotionRefusal } from '../engine/rv-robot-manual-motion';
import { robotMotionRefusal } from '../engine/rv-robot-point-editor';
import { robotComponent, robotInputError } from './robot-path-command-resolution';

interface ConfigurationArgs { robotPath: string; solutionIndex?: number; expected?: string }
function activeJog(ctx: CommandContext, a: ConfigurationArgs) {
  const robot = robotComponent(ctx.viewer.registry, a?.robotPath, 'RobotIK');
  if (!robot) return { reason: robotInputError(ctx.viewer.registry, a?.robotPath, 'RobotIK')! };
  const jog = robotJogOf(robot);
  if (!jog) return { reason: `Jog is not active on '${robot.node.name}'` };
  return { robot, jog };
}
async function ensureJog(ctx: CommandContext, a: ConfigurationArgs, verb: string) {
  const active = activeJog(ctx, a); if ('reason' in active) throw new Error(active.reason);
  const registry = ctx.viewer.registry;
  await ctx.viewer.features.ensure('robot-quick-program', `command:ik.robot.${verb}`);
  if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || robotJogOf(active.robot) !== active.jog
    || robotComponent(registry, a.robotPath, 'RobotIK') !== active.robot) throw new Error('Jog changed while loading robot tools');
  return active;
}
/** Exempt only this Jog's own claim. Runtime PRE and editor RAF retain their authority gates. */
export function jogOwnedMotionRefusal(ctx: CommandContext, robot: RVRobotIK): string | undefined {
  const gate = robotCommandRefusal('motion', ctx.viewer, robot); if (gate) return gate;
  const preview = robotPreviewFor(ctx.viewer, robot);
  if (!preview && (!ctx.viewer.currentModelRoot || !ctx.viewer.runtime?.isAttached || ctx.viewer.isSimulationPaused)) return 'Press Play to move the robot.';
  return preview ? robotMotionRefusal(robot, preview.ownerOf?.(robot), false, true) : robotPathMotionRefusal(robot);
}
function switchPlan(ctx: CommandContext, a: ConfigurationArgs) {
  const active = activeJog(ctx, a); if ('reason' in active) return { reason: active.reason! };
  const reason = jogOwnedMotionRefusal(ctx, active.robot);
  if (reason) return { reason };
  if (active.jog.profileActive) return { reason: 'A Jog-owned motion is already active' };
  const set = active.jog.configurations(), index = a.solutionIndex;
  if (a.expected !== undefined && a.expected !== set.expected) return { reason: robotJogStaleConfigurationsRefusal };
  if (!Number.isInteger(index) || index! < 0 || index! >= set.solutionCount) {
    return { reason: `solutionIndex ${index} is out of range (0..${set.solutionCount - 1})${set.reason ? `: ${set.reason}` : ''}` };
  }
  const destinations = set.solutions[index!].slice();
  if (set.railMm !== undefined) destinations.push(set.railMm);
  const invalid = active.jog.profileRefusal(destinations);
  return invalid ? { reason: invalid } : { ...active, destinations };
}
const configurations: CommandImpl<ConfigurationArgs, unknown> = {
  enabled(ctx, a) { const active = activeJog(ctx, a); return 'reason' in active ? { reason: active.reason! } : true; },
  async run(ctx, a) {
    const active = await ensureJog(ctx, a, 'configurations');
    return active.jog.configurations();
  },
};
const previewConfiguration: CommandImpl<ConfigurationArgs, unknown> = {
  enabled(ctx, a) {
    const active = activeJog(ctx, a); if ('reason' in active) return { reason: active.reason! };
    const plan = active.jog.configurationPreviewPlan(a.solutionIndex, a.expected);
    return 'reason' in plan ? { reason: plan.reason } : true;
  },
  async run(ctx, a) {
    const active = await ensureJog(ctx, a, 'previewConfiguration');
    const preview = active.jog.previewConfiguration(a.solutionIndex, a.expected); if ('reason' in preview) throw new Error(preview.reason);
    return { previewed: a.solutionIndex !== undefined, robotPath: a.robotPath, expected: preview.expected };
  },
};
const switchConfiguration: CommandImpl<ConfigurationArgs, unknown> = {
  enabled(ctx, a) { const plan = switchPlan(ctx, a); return 'reason' in plan ? { reason: plan.reason! } : true; },
  async run(ctx, a) {
    await ensureJog(ctx, a, 'switchConfiguration');
    const plan = switchPlan(ctx, a); if ('reason' in plan) throw new Error(plan.reason);
    // F3: joint interpolation moves the TCP between equal endpoints; no collision check.
    const reason = plan.jog.startProfile(plan.destinations, true); if (reason) throw new Error(reason);
    return { started: true, robotPath: a.robotPath, solutionIndex: a.solutionIndex };
  },
};
export const robotConfigurationCommands = { configurations, previewConfiguration, switchConfiguration };
