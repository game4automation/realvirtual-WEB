// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from './rv-command-registry';
import { inventoryRetargetReferences, retargetCandidates } from '../engine/rv-retarget-inventory';
import { getProblemsDocument } from './problems-store';

export const referenceRetargetCandidatesQuery: CommandImpl<{ placement?: string }> = {
  enabled: (_ctx, args) => args?.placement === undefined || typeof args.placement === 'string'
    ? true : { reason: 'placement must be an occurrence or a display path' },
  async run(ctx, args) {
    const documentKey = getProblemsDocument();
    await ctx.viewer.whenSceneReady();
    if (ctx.isCurrent?.() === false || getProblemsDocument() !== documentKey) throw new Error('Document changed during reference inventory');
    const registry = ctx.viewer.registry;
    if (!registry) return { groups: [] };
    const groups = inventoryRetargetReferences(registry)
      .filter(g => !args?.placement || g.occurrence === args.placement || g.placement === args.placement)
      .map(g => ({ ...g, candidates: retargetCandidates(registry, g) }));
    return { groups };
  },
};
