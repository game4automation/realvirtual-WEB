// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { CommandError, type CommandImpl } from './rv-command-registry';
import type { OverlayVisibilityArgs } from './overlay-command';
import { OVERLAY_CATEGORIES, type OverlayCategory, setOverlayVisible } from '../overlay-visibility-store';
import { boolArg } from './command-arg-validation';

/** One implementation for toolbar, Display, start layouts and MCP. */
export const viewOverlay: CommandImpl<OverlayVisibilityArgs> = {
  enabled: () => true,
  run: ({ viewer }, args) => {
    const valid = OVERLAY_CATEGORIES.map(c => c.id);
    if (!valid.includes(args?.category as OverlayCategory)) {
      throw new CommandError(`Unknown overlay category. Valid values: ${valid.join(', ')}`);
    }
    boolArg('visible', args.visible);
    setOverlayVisible(args.category as OverlayCategory, args.visible);
    viewer?.markRenderDirty();
    return { category: args.category, visible: args.visible };
  },
};
