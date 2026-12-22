// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandContext, CommandDescriptor, CommandImpl } from './rv-command-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotComponent, robotInputError } from './robot-path-command-resolution';
import { robotGizmoRotation, setRobotGizmoRotation } from '../engine/rv-robot-gizmo-session';
import { robotReachCacheFor } from '../engine/rv-robot-reach-cache';

/** Open discovery only; validation and execution load on command/component demand. */
export function robotQuickDescriptors(): CommandDescriptor<never, unknown>[] {
  const quick = (['teach', 'goTo', 'jog'] as const).map((verb): CommandDescriptor<never, unknown> => ({
    id: `ik.robot.${verb}`, label: verb === 'teach' ? 'Teach point' : verb === 'jog' ? 'Jog' : 'Move robot',
    scope: 'none', readOnly: false, available: true, unavailableReason: 'Robot tools unavailable',
    toolClass: verb === 'teach' ? 'edit' : 'sim', macro: verb === 'teach',
    ...(verb === 'teach' ? { undoLabel: 'Teach robot point' } : {}),
    argsSchema: verb === 'teach' ? { robotPath: 'string', pathPath: 'string' }
      : verb === 'jog' ? { robotPath: 'string', on: 'boolean', frame: 'string', stepMm: 'number', stepDeg: 'number', speedPercent: 'number' }
      : { robotPath: 'string', targetPath: 'string', home: 'boolean' },
    impl: async () => (verb === 'jog' ? (await import('./robot-jog-command')).robotJogCommand
      : (await import('./robot-quick-commands')).robotQuickCommands[verb]) as CommandImpl<never, unknown>,
  }));
  const configurations = (['configurations', 'previewConfiguration', 'switchConfiguration'] as const)
    .map((verb): CommandDescriptor<never, unknown> => ({
      id: `ik.robot.${verb}`, label: verb === 'configurations' ? 'Jog configurations'
        : verb === 'previewConfiguration' ? 'Preview configuration' : 'Switch configuration',
      scope: 'none', readOnly: verb === 'configurations', toolClass: verb === 'configurations' ? 'read' : 'sim', macro: false,
      available: true, unavailableReason: 'Robot tools unavailable',
      argsSchema: verb === 'configurations' ? { robotPath: 'string' } : { robotPath: 'string', solutionIndex: 'number', expected: 'string' },
      impl: async () => (await import('./robot-configuration-commands')).robotConfigurationCommands[verb] as CommandImpl<never, unknown>,
    }));
  // Like editor.toggleTransformTool: session UI, allowed in a read-only document.
  // scope:none + macro:false avoids the authored-edit gate; actual moves keep their gates.
  const rotate: CommandImpl<{ on?: boolean }, { rotate: boolean }> = {
    enabled: (_ctx, a) => a?.on == null || typeof a.on === 'boolean' ? true : { reason: 'on must be a boolean' },
    run: (_ctx, a) => {
      setRobotGizmoRotation(a?.on ?? !robotGizmoRotation());
      return { rotate: robotGizmoRotation() };
    },
  };
  const pointSolutions = (['solutions', 'toggleSolutions'] as const).map((verb): CommandDescriptor<never, unknown> => ({
    id: `ik.target.${verb}`, label: verb === 'solutions' ? 'Point solutions' : 'Solutions',
    scope: 'none', readOnly: verb === 'solutions', toolClass: verb === 'solutions' ? 'read' : 'edit', macro: false,
    available: true, unavailableReason: 'Robot tools unavailable',
    argsSchema: verb === 'solutions' ? { targetPath: 'string', pathPath: 'string' } : { targetPath: 'string', pathPath: 'string', on: 'boolean' },
    impl: async () => {
      const commands = await import('./robot-point-solutions-command');
      return (verb === 'solutions' ? commands.robotPointSolutionsCommand : commands.robotPointToggleSolutionsCommand) as CommandImpl<never, unknown>;
    },
  }));
  return [...quick, ...configurations, ...pointSolutions, {
    id: 'robot.point.chooseConfiguration', label: 'Choose point configuration', scope: 'none', readOnly: false, toolClass: 'edit', macro: false,
    available: true, unavailableReason: 'Point kind unavailable', argsSchema: { targetPath: 'string', index: 'number' },
    impl: async () => (await import('./robot-point-kind-commands')).pointKindConfigurationCommand as CommandImpl<never, unknown>,
  }, {
    id: 'ik.target.toggleParameters', label: 'Edit parameters', scope: 'none', readOnly: false, toolClass: 'edit', macro: false,
    available: true, unavailableReason: 'Robot tools unavailable', argsSchema: { targetPath: 'string', on: 'boolean' },
    impl: async () => (await import('./robot-point-parameters-command')).robotPointParametersCommand as CommandImpl<never, unknown>,
  }, {
    id: 'ik.robot.toggleRotation', label: 'Rotate', scope: 'none', readOnly: false, toolClass: 'edit', macro: false,
    available: true, unavailableReason: 'Robot tools unavailable', argsSchema: { on: 'boolean' },
    eagerImpl: rotate as CommandImpl<never, unknown>, impl: async () => rotate as CommandImpl<never, unknown>,
  }];
}

interface StopArgs { robotPath: string }
function robotFor(ctx: CommandContext, a: StopArgs): RVRobotIK | null {
  return robotComponent(ctx.viewer.registry, a?.robotPath, 'RobotIK') ?? null;
}
const stop: CommandImpl<StopArgs, unknown> = {
  enabled: (ctx, a) => robotFor(ctx, a) ? true : { reason: robotInputError(ctx.viewer.registry, a?.robotPath, 'RobotIK')! },
  async run(ctx, a) {
    const robot = robotFor(ctx, a), registry = ctx.viewer.registry;
    if (!robot) throw new Error(robotInputError(ctx.viewer.registry, a?.robotPath, 'RobotIK')!);
    await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.robot.stop');
    if (ctx.viewer.registry !== registry || robotFor(ctx, a) !== robot) throw new Error('Robot changed while loading robot tools');
    const { stopRobotMotion } = await import('../engine/rv-robot-manual-motion');
    const { robotPreview } = await import('../engine/rv-robot-preview-port');
    if (ctx.viewer.registry !== registry || robotFor(ctx, a) !== robot) throw new Error('Robot changed while loading robot tools');
    robotPreview.current?.stop(robot);
    stopRobotMotion(robot);
    return { stopped: true, robotPath: a.robotPath };
  },
};

/** Open descriptor: discovery never needs the motion body or a new MCP tool. */
export function robotStopDescriptor(): CommandDescriptor<StopArgs, unknown> {
  return { id: 'ik.robot.stop', label: 'Stop robot', scope: 'none', readOnly: false, toolClass: 'sim', macro: false,
    available: true, unavailableReason: 'Robot tools unavailable', argsSchema: { robotPath: 'string' }, eagerImpl: stop, impl: async () => stop };
}

interface ProblemArgs { pathPath: string }

/** Selection changes view state only (commands-mcp rule 5), so this is a read query.
 * It edits no document or motion, including when authority prevents the point editor from posing. */
export function robotSelectFirstProblemDescriptor(): CommandDescriptor<ProblemArgs, unknown> {
  const pathFor = (ctx: CommandContext, a: ProblemArgs) => robotComponent(ctx.viewer.registry, a?.pathPath, 'IKPath');
  const impl: CommandImpl<ProblemArgs, unknown> = {
    enabled: (ctx, a) => pathFor(ctx, a)?.robot ? true : { reason: robotInputError(ctx.viewer.registry, a?.pathPath, 'IKPath') ?? 'pathPath must resolve to an IKPath with a RobotIK' },
    async run(ctx, a) {
      const registry = ctx.viewer.registry, path = pathFor(ctx, a), robot = path?.robot;
      if (!path || !robot) throw new Error(robotInputError(ctx.viewer.registry, a?.pathPath, 'IKPath') ?? 'pathPath must resolve to an IKPath with a RobotIK');
      await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.path.selectFirstProblem');
      const { robotPointDisplayRefusal } = await import('../engine/rv-robot-point-editor');
      const { ikEditStore } = await import('./ik-edit-store');
      if (ctx.signal?.aborted || ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || pathFor(ctx, a) !== path || path.robot !== robot) throw new Error('Path changed while loading robot tools');
      const entry = robotReachCacheFor(ctx.viewer).read(path);
      const target = (entry.state === 'warn' || entry.state === 'error') && entry.firstProblem !== undefined ? path.targets[entry.firstProblem] : undefined;
      const targetPath = target && registry?.getPathForNode(target.node);
      if (targetPath) ctx.viewer.selectionManager.select(targetPath);
      // This query only selects a view. Consume the editor's authoring refusal
      // when one opens; do not require a saveable document to report reachability.
      const active = ikEditStore.getSnapshot();
      const blockedReason = robotPointDisplayRefusal(robot)
        ?? (targetPath && active?.path === targetPath ? active.blockedReason : undefined);
      return { selected: !!targetPath, targetPath, blockedReason };
    },
  };
  return { id: 'ik.path.selectFirstProblem', label: 'Select first unreachable point', scope: 'none', readOnly: true,
    toolClass: 'read', macro: false, available: true, unavailableReason: 'Robot tools unavailable',
    argsSchema: { pathPath: 'string' }, eagerImpl: impl, impl: async () => impl };
}
