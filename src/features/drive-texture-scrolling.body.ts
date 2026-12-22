// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * drive-texture-scrolling.body.ts — body of the on-demand DriveTextureScrolling
 * feature (plan-2333). Imported ONLY through `drive-texture-scrolling.register.ts`.
 * Importing it registers the component factory (module side effect of
 * `rv-drive-texture-scrolling`) before `activate` runs; the per-tick registry is the
 * viewer's `textureScrollManager`, so there is nothing else to install.
 */

import type { RVViewer } from '../core/rv-viewer';
import '../core/engine/rv-drive-texture-scrolling';

//! Activates DriveTextureScrolling. Idempotent — everything happened on import.
export function activate(_viewer: RVViewer): void {
  // nothing left to do
}
