// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { DESWorkspacePlugin } from '../plugins/des/des-workspace-plugin';
import { DES_WORKSPACE_FEATURE } from './des-workspace.register';
import { pluginActivationCurrent } from './plugin-activation-current';

export async function activate(viewer: RVViewer): Promise<void | false> {
  const current = pluginActivationCurrent(viewer, DES_WORKSPACE_FEATURE);
  await viewer.features.ensure('des', 'mode:des');
  if (!current()) return false;
  if (!viewer.getPlugin(DES_WORKSPACE_FEATURE)) {
    const plugin = new DESWorkspacePlugin();
    viewer.use(plugin, 'core');
    // plan-2695 P2: use() does not replay mode hooks for a late install.
    if (current() && viewer.modes.activeMode === 'des') plugin.onModeActivate('des', viewer);
  }
}
