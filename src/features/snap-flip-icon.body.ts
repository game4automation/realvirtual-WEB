// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { SnapFlipIconOverlay } from '../plugins/snap-point/snap-flip-icon-overlay';
import { SNAP_FLIP_ICON_FEATURE } from './snap-flip-icon.register';
import { pluginActivationCurrent } from './plugin-activation-current';

export function activate(viewer: RVViewer): void | false {
  if (!pluginActivationCurrent(viewer, SNAP_FLIP_ICON_FEATURE)()) return false;
  if (!viewer.getPlugin(SNAP_FLIP_ICON_FEATURE)) viewer.use(new SnapFlipIconOverlay(), 'core');
}
