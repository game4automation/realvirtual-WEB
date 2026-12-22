// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import type { AddConnectionArgs } from './connection-commands';
import { getBuiltinConnectionTypes, getConnectionSystem } from '../engine/rv-connection-registry';
import { isConnectionAddress } from '../engine/rv-connection-address';
import { parseNodeAddress } from '../engine/rv-node-id';
import { applyAddConnection, freshConnectionId } from './scene/rv-connection-edits';
import { getSceneStore } from './scene/scene-store-ref';
import { runLeaseBlocker } from './rv-run-lease';
import { getActiveAssetContext } from '../editor/active-asset-store';

function resolveArgs(_ctx: CommandContext, args: AddConnectionArgs): AddConnectionArgs {
  const type = typeof args?.type === 'string' ? args.type.trim() : 'StopOnExit';
  let config: unknown;
  try { config = JSON.parse(args?.configJson ?? '{}'); }
  catch { throw new CommandError('configJson must be a JSON object'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new CommandError('configJson must be a JSON object');
  }
  const defaults = getBuiltinConnectionTypes().find(t => t.type === type)?.configDefaults ?? {};
  return {
    source: typeof args?.source === 'string' ? args.source.trim() : '',
    target: typeof args?.target === 'string' ? args.target.trim() : '',
    type, configJson: JSON.stringify({ ...defaults, ...config }),
  };
}

export const addConnection: CommandImpl<AddConnectionArgs, { id: string }> = {
  resolveArgs,
  enabled(ctx, raw) {
    const store = getSceneStore();
    if (!store) return { reason: 'No document is open' };
    // A scene projected into the editor shares this history. A different asset
    // must never write an edge into the scene left behind it.
    if (ctx.mode === 'editor' && getActiveAssetContext()?.doc.document !== store.document) {
      return { reason: 'The active document cannot accept scene connection edits' };
    }
    if (!store.acceptsOps) return { reason: 'The document is busy' };
    if (runLeaseBlocker()) return { reason: 'experiment-running' };
    let args: AddConnectionArgs;
    try { args = resolveArgs(ctx, raw); }
    catch (e) { return { reason: (e as Error).message }; }
    for (const key of ['source', 'target'] as const) {
      const address = args[key];
      if (!isConnectionAddress(address)) return { reason: `${key} must be a node address` };
      const { nodeId, occurrence } = parseNodeAddress(address);
      if (!ctx.viewer.registry?.getNodeByAddress(nodeId, occurrence)) {
        return { reason: `${key} node is unavailable: ${address}` };
      }
    }
    if (args.source === args.target) return { reason: 'A connection needs two different nodes' };
    if (!getBuiltinConnectionTypes().some(t => t.type === args.type) && !getConnectionSystem().getType(args.type!)) {
      return { reason: `Unknown connection type: ${args.type}` };
    }
    return true;
  },
  async run(ctx, raw) {
    const args = resolveArgs(ctx, raw);
    const id = freshConnectionId();
    await applyAddConnection({
      id, source: args.source, target: args.target, type: args.type!, config: JSON.parse(args.configJson!),
    });
    return { id };
  },
};
