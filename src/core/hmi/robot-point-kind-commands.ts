// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotInput } from './robot-path-command-resolution';
import type { CommandImpl } from './rv-command-registry';
import { commandRegistry } from './rv-command-registry';
import { robotTools } from '../engine/rv-robot-tools-port';
import { isReleased } from '../rv-release-gate';

/** Session selector; the chosen kind's command owns validation, undo and macro recording. */
export const pointKindConfigurationCommand: CommandImpl<{ targetPath: string; index: number }, unknown> = {
  enabled(ctx, args) {
    if (!isReleased('robot.pointGizmo')) return { reason: 'Robot point editing is unavailable' };
    const hit = robotInput(ctx.viewer.registry, args?.targetPath);
    if ('error' in hit) return { reason: hit.error };
    const { node } = hit;
    const c = node && robotTools.pointKinds?.(ctx.viewer).candidate(node);
    return c && Number.isInteger(args.index) && c.adapter.configurations(c)[args.index]
      ? c.adapter.editRefusal(c) ? { reason: c.adapter.editRefusal(c)! } : true : { reason: 'Point configuration unavailable' };
  },
  async run(ctx, args) {
    const hit = robotInput(ctx.viewer.registry, args.targetPath);
    if ('error' in hit) throw new Error(hit.error);
    const { node } = hit;
    const c = node && robotTools.pointKinds?.(ctx.viewer).candidate(node);
    const choice = c && c.adapter.configurations(c)[args.index];
    if (!choice) throw new Error('Point configuration unavailable');
    const result = await commandRegistry.execute(choice.command.id, choice.command.args, { viewer: ctx.viewer, origin: ctx.origin ?? 'ui' });
    if (!result.ok) throw new Error(result.reason);
    return result.value;
  },
};
