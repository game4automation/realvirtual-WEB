// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import { COMMAND_LOADING_REASON, CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';

type Body = CommandImpl<never, unknown>;
type Module = { readonly impls: Readonly<Record<string, Body | undefined>> };

/** Open dispatcher only: planner calls never load the asset-editor implementation. */
export function mechanismPlannerDispatch(
  id: string, editor: () => Promise<Module>, planner: () => Promise<Module>,
): Body {
  let editorBody: Body | undefined, plannerBody: Body | undefined;
  const refusal = (ctx: CommandContext): CommandError | undefined => {
    if (ctx.mode === 'editor') return ['mechanism.teach', 'mechanism.pathRun', 'mechanism.pathStop', 'mechanism.moveToTarget',
      'mechanism.pathLinkPicker', 'mechanism.plannerJog'].includes(id)
      ? new CommandError('mechanism-editor-active: Use mechanism.trajectoryRun in the asset editor',
        { code: 'mechanism-editor-active', hint: 'mechanism.trajectoryRun' }, 'refused') : undefined;
    if (!isReleased('mechanism.plannerPaths')) return new CommandError(
      'unavailable: Mechanism planner paths are an internal development feature',
      { code: 'mechanism-planner-unavailable', gate: 'mechanism.plannerPaths' }, 'unavailable');
    return undefined;
  };
  const current = (ctx: CommandContext) => ctx.mode === 'editor' ? editorBody : plannerBody;
  return {
    async forContext(ctx) {
      const blocked = refusal(ctx); if (blocked) throw blocked;
      if (ctx.mode === 'editor') {
        editorBody = (await editor()).impls[id];
        return editorBody ?? null;
      }
      if (!ctx.viewer.features.isDeclared('mechanism-planner')) {
        throw new CommandError('Mechanism planner unavailable in this edition', undefined, 'unavailable');
      }
      await ctx.viewer.features.ensure('mechanism-planner', `command:${id}`, ctx.isCurrent);
      if (ctx.isCurrent?.() === false) throw new CommandError('Document changed while loading mechanism planner', undefined, 'stale');
      plannerBody = (await planner()).impls[id];
      // Private runtime commands resolve their component modules only after activation.
      if (plannerBody?.forContext) plannerBody = await plannerBody.forContext(ctx) ?? undefined;
      return plannerBody ?? null;
    },
    enabled(ctx, args) {
      const blocked = refusal(ctx);
      if (blocked) return { reason: blocked.message, details: blocked.details,
        ...(blocked.kind === 'refused' ? { kind: blocked.kind } : {}) };
      return current(ctx)?.enabled(ctx, args) ?? { reason: COMMAND_LOADING_REASON };
    },
    resolveArgs(ctx, args) {
      const blocked = refusal(ctx); if (blocked) throw blocked;
      const body = current(ctx);
      if (!body?.resolveArgs) throw new CommandError(COMMAND_LOADING_REASON, undefined, 'unavailable');
      return body.resolveArgs(ctx, args);
    },
    run(ctx, args) {
      const blocked = refusal(ctx); if (blocked) throw blocked;
      const body = current(ctx);
      if (!body) throw new CommandError(COMMAND_LOADING_REASON, undefined, 'unavailable');
      return body.run(ctx, args);
    },
  };
}
