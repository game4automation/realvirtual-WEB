// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl, CommandContext } from '../hmi/rv-command-registry';
import { generatedFamilyOf, parseParametricComponent } from '../engine/rv-parametric-component';
import { regenerateParametric } from './rv-parametric-regenerate';
import { pathInPlacedContent } from '../engine/rv-reference-scope';
interface Args { address: string; values: string }
function target(ctx: CommandContext, address: string) {
  const split = String(address ?? '').lastIndexOf('#');
  return split < 0 ? null : ctx.viewer.registry?.getNodeByAddress(address.slice(split + 1), address.slice(0, split)) ?? null;
}
export const setParametricParamsImpl: CommandImpl<Args> = {
  enabled(ctx, args) {
    const node = target(ctx, args.address);
    if (!node || !parseParametricComponent(node.userData.realvirtual?.ParametricComponent).ok) return { reason: 'The family address does not resolve' };
    if (generatedFamilyOf(node)) return { reason: 'Child parameters are controlled by the parent family' };
    // A family inside a placed asset is baked content (no `_Parts`): it cannot be
    // regenerated here (nighttest 2026-11-08). Refuse before any op is recorded.
    const path = ctx.viewer.registry?.getPathForNode(node);
    if (path && pathInPlacedContent(path, ctx.viewer.registry)) {
      return { reason: 'This family is part of a placed asset. Change its parameters in the Layout Planner, or open the asset to edit its family.' };
    }
    return true;
  },
  async run(ctx, args) {
    const node = target(ctx, args.address);
    const path = node && ctx.viewer.registry?.getPathForNode(node);
    if (!ctx.doc || path == null) throw new Error('The family address does not resolve');
    const values: unknown = JSON.parse(args.values);
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('values must be a JSON object');
    return regenerateParametric({ viewer: ctx.viewer, doc: ctx.doc }, path, values as Record<string, unknown>, {
      requestedByCommand: true, signal: ctx.signal, allowConsentDialog: ctx.origin === 'ui',
    });
  },
};
