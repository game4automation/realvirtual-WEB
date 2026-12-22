// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandContext, CommandImpl } from '../../core/hmi/rv-command-registry';
import { CommandError } from '../../core/hmi/rv-command-registry';
import { ERR_DOCUMENT_CHANGED } from '../../core/editor/rv-editor-guard-core';
import { ensureSignalUsageWiring } from '../../core/hmi/use-signal-usages';
import { collectNodeSignals, resolveSignalAnchor } from '../../features/selection-signals.collect';

export interface SignalOfNodeArgs { path?: string; rootOfPlacement?: boolean; limit?: number }

const queryPath = (ctx: CommandContext, args: SignalOfNodeArgs) => args?.path?.trim() || ctx.selection[0];

export const signalOfNodeImpl: CommandImpl<SignalOfNodeArgs, unknown> = {
  enabled(ctx, args) {
    const path = queryPath(ctx, args);
    if (!path) return { reason: 'Provide path or select a node' };
    if (!ctx.viewer.registry?.getNodeExact(path)) return { reason: `Node not found: ${path}` };
    if (args?.rootOfPlacement !== undefined && typeof args.rootOfPlacement !== 'boolean') return { reason: 'rootOfPlacement must be a boolean' };
    if (args?.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) return { reason: 'limit must be a positive integer' };
    return true;
  },
  async run(ctx, args) {
    // Capture the argument/dispatch selection before the asynchronous feature load.
    const path = queryPath(ctx, args)!;
    const root = ctx.viewer.currentModelRoot;
    await ctx.viewer.features.ensure('selection-signals', 'command:signal.ofNode');
    if (ctx.isCurrent?.() === false || ctx.viewer.currentModelRoot !== root) throw new CommandError(ERR_DOCUMENT_CHANGED, undefined, 'stale');
    const node = ctx.viewer.registry?.getNodeExact(path);
    if (!node) throw new Error(`Node not found: ${path}`);
    ensureSignalUsageWiring(ctx.viewer);
    const result = collectNodeSignals(ctx.viewer, resolveSignalAnchor(ctx.viewer, node, args?.rootOfPlacement));
    const limit = args?.limit ?? 200;
    return {
      anchor: result.anchor,
      selection: path,
      signals: result.entries.slice(0, limit).map(entry => {
        const primary = entry.usages[0];
        return {
          ...entry,
          source: primary ? primary.kind === 'slot' ? 'slot' : 'usage' : 'node',
          ...(primary ? { component: primary.component, componentPath: primary.carrierPath, field: primary.field } : {}),
        };
      }),
      total: result.entries.length,
      truncated: result.entries.length > limit,
    };
  },
};
