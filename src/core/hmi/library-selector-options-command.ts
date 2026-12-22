// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { parseNodeAddress } from '../engine/rv-node-id';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { librarySelectorConfig, librarySelectorOptions } from '../library/library-selector-source';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';

function selectorNode(ctx: CommandContext, name: string): Object3D | null {
  if (typeof name !== 'string' || !name) return null;
  if (!name.includes('#')) return ctx.viewer.registry?.getNodeExact(name) ?? null;
  const address = parseNodeAddress(name);
  return ctx.viewer.registry?.getNodeByAddress(address.nodeId, address.occurrence) ?? null;
}

export const librarySelectorOptionsCommand: CommandImpl<{ node: string }> = {
  enabled: (ctx, args) => {
    const node = selectorNode(ctx, args?.node);
    return node && librarySelectorConfig(node) ? true : { reason: 'node must name a LibrarySelector' };
  },
  run: async (ctx, args) => {
    const root = ctx.viewer.currentModelRoot;
    const document = ctx.viewer.documentOpenId;
    const current = () => ctx.isCurrent?.() !== false && root === ctx.viewer.currentModelRoot
      && document === ctx.viewer.documentOpenId;
    await ctx.viewer.features.ensure('library-selector', 'command:librarySelector.options');
    if (!current()) throw new CommandError('The document changed', undefined, 'stale');
    const node = selectorNode(ctx, args.node);
    if (!node) throw new CommandError('The selector is no longer available');
    if (!isAssetSocket(node)) throw new CommandError('library-selector-no-socket');
    const options = await librarySelectorOptions(node, librarySelectorConfig(node)!);
    if (!current()) throw new CommandError('The document changed', undefined, 'stale');
    if (options.state === 'superseded') throw new CommandError('The document changed', undefined, 'stale');
    return options;
  },
};
