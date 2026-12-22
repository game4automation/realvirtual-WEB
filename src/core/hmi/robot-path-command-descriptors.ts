// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import { resolveBoundPath, robotInput } from './robot-path-command-resolution';
import type { CommandContext, CommandDescriptor, CommandImpl } from './rv-command-registry';
import { CommandError } from './rv-command-registry';
import { robotTools } from '../engine/rv-robot-tools-port';
import { valueOrThrowToolJson } from './rv-command-context';
import { ikPointDeleteRefusal, resolveIKPointDeleteArgs } from './ik-point-delete';

const textArg = (v: unknown): string | undefined => {
  const text = v == null ? '' : String(v).trim();
  return text || undefined;
};
interface RunArgs { pathPath?: string; robotPath?: string; timeoutMs?: number }
interface RemoveArgs { targetPath?: string; pathPath?: string; index?: number; robotPath?: string; keepNode?: boolean; force?: boolean }

function runInput(ctx: CommandContext, args: RunArgs): RunArgs | { error: string } {
  const registry = ctx.viewer.registry;
  const path = resolveBoundPath(registry, args?.pathPath);
  if ('error' in path) return path;
  const robot = args?.robotPath === undefined ? undefined : robotInput(registry, args.robotPath, 'RobotIK');
  if (robot && 'error' in robot) return robot;
  if (robot && robot.node !== path.robot.node) return { error: 'The path does not belong to robotPath' };
  return { pathPath: path.address, ...(robot ? { robotPath: robot.address } : {}), timeoutMs: args?.timeoutMs ?? 120_000 };
}

/** The menu and MCP register these same descriptors. Only execution loads the legacy tool body. */
export function robotPathCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const run: CommandImpl<RunArgs, Record<string, unknown>> = {
    enabled(ctx, a) {
      const result = runInput(ctx, a);
      if ('error' in result) return { reason: result.error };
      const reason = robotTools.current?.runRefusal(ctx, a);
      return reason ? { reason } : true;
    },
    resolveArgs(ctx, a) {
      const result = runInput(ctx, a);
      if ('error' in result) throw new Error(result.error);
      return result;
    },
    async run(ctx, a) {
      const registry = ctx.viewer.registry;
      const { McpRobotTools } = await import('../../plugins/mcp-bridge/rv-mcp-robot-tools');
      if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry) throw new CommandError('Document changed while loading robot tools', undefined, 'stale');
      const enabled = run.enabled(ctx, a);
      if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
      const value = await new McpRobotTools(() => ctx.viewer, { registerCommands: false }).runOrStopPath(a?.pathPath, a?.timeoutMs, ctx.signal, false);
      return 'finished' in value ? value : valueOrThrowToolJson(JSON.stringify(value));
    },
  };
  const remove: CommandImpl<RemoveArgs, Record<string, unknown>> = {
    enabled(ctx, a) {
      const reason = robotTools.current?.removeRefusal(ctx, a) ?? (!robotTools.current && a?.keepNode === true ? 'Robot tools are loading' : undefined);
      const blocked = reason ?? ikPointDeleteRefusal(ctx.viewer, a ?? {});
      return blocked ? { reason: blocked } : true;
    },
    resolveArgs: (ctx, a) => resolveIKPointDeleteArgs(ctx.viewer.registry, {
      targetPath: textArg(a?.targetPath), pathPath: textArg(a?.pathPath), index: a?.index,
      ...(a?.robotPath ? { robotPath: a.robotPath } : {}), keepNode: a?.keepNode === true, force: a?.force === true }),
    async run(ctx, a) {
      const registry = ctx.viewer.registry;
      const { McpRobotTools } = await import('../../plugins/mcp-bridge/rv-mcp-robot-tools');
      if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry) throw new CommandError('Document changed while loading robot tools', undefined, 'stale');
      const enabled = remove.enabled(ctx, a);
      if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
      return valueOrThrowToolJson(await new McpRobotTools(() => ctx.viewer, { registerCommands: false }).removeTarget(a?.targetPath, a?.pathPath, a?.index, a?.keepNode, a?.force));
    },
  };
  return [
    { id: 'ikPath.setWorkObjectHome', label: 'Set WorkObject home', undoLabel: 'Set WorkObject home',
      toolClass: 'edit', macro: true, readOnly: false, scope: 'none', available: true,
      unavailableReason: 'Robot tools unavailable', argsSchema: { path: 'string', pos: 'number[]', rot: 'number[]' },
      impl: async () => (await import('./ik-path-workobject-home-command')).ikPathSetWorkObjectHome },
    ...robotPointCommandDescriptors(),
    { id: 'ik.path.generateSt', label: 'Generate ST from path', toolClass: 'edit', macro: true, readOnly: false,
      scope: 'none', available: isReleased('robot.pointBinding'),
      unavailableReason: 'unavailable: ST generation is an internal development feature',
      argsSchema: { path: 'string', name: 'string' },
      impl: async () => isReleased('robot.pointBinding') ? (await import('./ik-path-generate-st-command')).ikPathGenerateSt : null },
    { id: 'ik.target.teach', label: 'Teach path point', undoLabel: 'Teach path point', toolClass: 'edit', macro: true, readOnly: false, scope: 'none', available: true, unavailableReason: 'Robot tools unavailable', argsSchema: { targetPath: 'string', snapshotJson: 'string' }, impl: async () => (await import('./robot-point-commands')).pointTeach },
    { id: 'ik.target.setInterpolation', label: 'Set interpolation', undoLabel: 'Set interpolation', toolClass: 'edit', macro: true, readOnly: false, scope: 'none', available: true, unavailableReason: 'Robot tools unavailable', argsSchema: { targetPath: 'string', mode: 'string' }, impl: async () => (await import('./robot-point-commands')).pointInterpolation },
    { id: 'ik.target.nameForPlc', label: 'Name for PLC\u2026', toolClass: 'read', macro: false, readOnly: true,
      scope: 'none', available: isReleased('robot.pointBinding'), unavailableReason: 'PLC point naming is unavailable',
      argsSchema: { target: 'string' }, impl: async () => (await import('./ik-target-plc-name-presentation')).ikTargetNameForPlc },
    { id: 'ik.target.setPlcName', label: 'Set PLC point name',
      toolClass: 'edit', macro: true, readOnly: false, scope: 'none', available: true,
      unavailableReason: 'unavailable: PLC is not available in this build',
      argsSchema: { target: 'string', group: 'string', variable: 'string', preservedGroup: 'object' },
      impl: async () => (await import('./ik-target-bind-st-command')).ikTargetSetPlcName },
    { id: 'ik.target.stUsages', label: 'ST point usages', toolClass: 'read', macro: false, readOnly: true,
      scope: 'none', available: isReleased('robot.pointBinding'), unavailableReason: 'unavailable: ST point usages are not available in this build',
      argsSchema: { target: 'string' }, impl: async () => (await import('./ik-target-bind-st-command')).ikTargetStUsages },
    { id: 'ik.target.openStBinding', label: 'Open ST binding', toolClass: 'read', macro: false, readOnly: true,
      scope: 'none', available: isReleased('robot.pointBinding'), unavailableReason: 'unavailable: ST point binding is an internal development feature',
      argsSchema: { target: 'string' },
      impl: async () => isReleased('robot.pointBinding') ? (await import('./ik-target-bind-st-command')).ikTargetOpenStBinding : null },
    { id: 'ik.path.run', label: 'Run IK path', toolClass: 'sim', macro: false, readOnly: false,
      timeoutMs: 600_000, cancellable: true, scope: 'none', available: true, unavailableReason: 'Not available',
      argsSchema: { pathPath: 'string', robotPath: 'string', timeoutMs: 'number' }, eagerImpl: run, impl: async () => run },
    // plan-2585: the session switch of a sample path - a runtime action like ik.path.run (no undo step, no macro line).
    { id: 'ik.path.setSampleActive', label: 'Enable sample path', toolClass: 'sim', macro: false, readOnly: false,
      scope: 'none', available: true, unavailableReason: 'Robot tools unavailable',
      argsSchema: { pathPath: 'string', active: 'boolean' },
      impl: async () => (await import('./ik-path-sample-command')).ikPathSetSampleActive },
    { id: 'ik.target.insert', label: 'Insert path point', undoLabel: 'Insert path point', toolClass: 'edit',
      macro: true, readOnly: false, scope: 'none', available: true, unavailableReason: 'Robot tools unavailable',
      argsSchema: { pathPath: 'string', targetPath: 'string', where: 'string' },
      impl: async () => (await import('./robot-point-insert')).robotPointInsert },
    { id: 'ik.target.remove', label: 'Delete IK waypoint', undoLabel: 'Delete IK waypoint', macro: true, readOnly: false,
      scope: 'none', available: true, unavailableReason: 'Not available',
      argsSchema: { targetPath: 'string', pathPath: 'string', index: 'number', keepNode: 'boolean', robotPath: 'string', force: 'boolean' },
      mcp: { tool: 'web_robot_target_remove', params: [
        { name: 'targetPath', type: 'string', required: false }, { name: 'pathPath', type: 'string', required: false },
        { name: 'index', type: 'integer', required: false }, { name: 'keepNode', type: 'boolean', required: false },
        { name: 'robotPath', type: 'string', required: false },
        { name: 'force', type: 'boolean', required: false },
      ] }, eagerImpl: remove, impl: async () => remove },
  ] as unknown as CommandDescriptor<never, unknown>[];
}

/** Metadata is shared verbatim regardless of which catalogue registers first. */
export function robotPointCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [
    { id: 'ik.target.set', label: 'Edit IK waypoint', undoLabel: 'Edit IK waypoint',
      argsSchema: { targetPath: 'string', pathPath: 'string', positionJson: 'string', rotationJson: 'string', fieldsJson: 'string', allowUnreachable: 'boolean', storeUnreachablePose: 'boolean' },
      mcp: { tool: 'web_robot_target_set', params: [
        { name: 'targetPath', type: 'string', required: true },
        { name: 'pathPath', type: 'string', required: false },
        { name: 'positionJson', type: 'string', required: false }, { name: 'rotationJson', type: 'string', required: false },
        { name: 'fieldsJson', type: 'string', required: false }, { name: 'allowUnreachable', type: 'boolean', required: false },
        // Together with allowUnreachable=true, store joint-limit rejected poses
        // with empty AxisPos. Omitted/false preserves the strict MCP refusal.
        { name: 'storeUnreachablePose', type: 'boolean', required: false },
      ] }, impl: async () => (await import('./robot-point-command-tools')).ikTargetSet },
    { id: 'ik.target.reorder', label: 'Reorder IK waypoints', undoLabel: 'Reorder IK waypoints',
      argsSchema: { fromIndex: 'number', toIndex: 'number', pathPath: 'string' },
      mcp: { tool: 'web_robot_target_reorder', params: [
        { name: 'fromIndex', type: 'integer', required: true }, { name: 'toIndex', type: 'integer', required: true },
        { name: 'pathPath', type: 'string', required: false },
      ] }, impl: async () => (await import('./robot-point-command-tools')).ikTargetReorder },
    { id: 'ik.target.solve', label: 'Solve IK waypoint', undoLabel: 'Solve IK waypoint',
      argsSchema: { targetPath: 'string', pathPath: 'string', solutionIndex: 'number', configuration: 'string' },
      mcp: { tool: 'web_robot_solve_target', params: [
        { name: 'targetPath', type: 'string', required: true }, { name: 'solutionIndex', type: 'integer', required: false },
        { name: 'pathPath', type: 'string', required: false }, { name: 'configuration', type: 'string', required: false },
      ] }, impl: async () => (await import('./robot-point-command-tools')).ikTargetSolve },
  ].map(d => ({ ...d, macro: true, readOnly: false, scope: 'none', available: true,
    unavailableReason: 'Robot tools unavailable' })) as unknown as CommandDescriptor<never, unknown>[];
}
