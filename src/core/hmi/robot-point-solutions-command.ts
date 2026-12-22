// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from './rv-command-registry';
import { inputRefusal, resolveRobotPoint } from './robot-path-command-resolution';
import { robotTools } from '../engine/rv-robot-tools-port';
import { ikEditStore } from './ik-edit-store';
import { popoverContentRegistry, popoverStore } from './popover-store';

interface Args { targetPath: string; pathPath?: string; on?: boolean }

export const robotPointSolutionsCommand: CommandImpl<Args, unknown> = {
  enabled: (ctx, a) => inputRefusal(resolveRobotPoint(ctx.viewer.registry, a?.targetPath, a?.pathPath)),
  async run(ctx, a) {
    const registry = ctx.viewer.registry, found = resolveRobotPoint(registry, a?.targetPath, a?.pathPath);
    if ('error' in found) throw new Error(found.error);
    await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.target.solutions');
    const current = resolveRobotPoint(registry, a.targetPath, a.pathPath);
    if (ctx.signal?.aborted || ctx.isCurrent?.() === false || ctx.viewer.registry !== registry
      || 'error' in current || current.robot !== found.robot || current.target !== found.target || current.ikPath !== found.ikPath) {
      throw new Error('Point changed while loading robot tools');
    }
    const set = robotTools.current?.pointConfigurations(found.robot, found.target, found.ikPath);
    if (!set) throw new Error('Robot solution authority unavailable');
    const { details, ...result } = set;
    return { ...result, solutions: set.solutions.map((angles, solutionIndex) => ({ solutionIndex, angles, ...details?.[solutionIndex] })) };
  },
};

/** Session presentation, like toggleParameters: no authored edit and no macro. */
export const robotPointToggleSolutionsCommand: CommandImpl<Args, { open: boolean }> = {
  enabled: (ctx, a) => {
    if (a?.on != null && typeof a.on !== 'boolean') return { reason: 'on must be a boolean' };
    const hit = resolveRobotPoint(ctx.viewer.registry, a?.targetPath, a?.pathPath);
    if ('error' in hit) return { reason: hit.error };
    return ikEditStore.isActiveFor(ctx.viewer, hit.path)
      && popoverContentRegistry.get('ik-solutions') ? true : { reason: 'Select an active path point' };
  },
  async run(ctx, a) {
    await ctx.viewer.features.ensure('robot-quick-program', 'command:ik.target.toggleSolutions');
    const enabled = robotPointToggleSolutionsCommand.enabled(ctx, a);
    if (enabled !== true) throw new Error(enabled.reason);
    if (ctx.signal?.aborted || ctx.isCurrent?.() === false) throw new Error('Point changed while loading robot tools');
    const request = popoverStore.getSnapshot();
    const open = a.on ?? !(request?.id === 'ik-solutions' && request.anchor === 'toolbar');
    if (open) {
      const hit = resolveRobotPoint(ctx.viewer.registry, a.targetPath, a.pathPath);
      if ('error' in hit) throw new Error(hit.error);
      const menu = { id: 'ik-solutions', anchor: 'toolbar' as const, title: 'Solutions', pathPath: hit.ikPathPath };
      popoverStore.show(menu);
    } else popoverStore.hide('ik-solutions');
    return { open };
  },
};
