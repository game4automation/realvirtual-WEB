// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { CommandContext } from '../../core/hmi/rv-command-registry';
import type { LibraryCatalogEntry } from '../../core/library/library-types';
import type { LayoutPlannerPlugin } from './index';
import { attachSocketTool as attach } from '../../core/engine/rv-socket-service';
export { socketWriteRefusal, socketToolReference, socketOverrideTarget, writeSocketValue, socketAtAddress }
  from '../../core/engine/rv-socket-service';

/** Compatibility wrapper for existing planner callers. */
export function attachSocketTool(ctx: CommandContext, _planner: LayoutPlannerPlugin, socket: Object3D, entry: LibraryCatalogEntry, ownSnapName?: string | null) {
  return attach(ctx, socket, entry, ownSnapName);
}
