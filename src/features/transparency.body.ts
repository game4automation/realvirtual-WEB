// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import '../core/engine/rv-transparency';
import { TransparencyManager } from '../core/engine/rv-transparency-manager';

/** The component factory registers on import; the viewer owns its frame manager. */
export function activate(viewer: RVViewer): void {
  viewer.transparency.manager ??= new TransparencyManager(viewer.transparency.requestRender);
}
