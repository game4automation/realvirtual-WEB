// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { IKPathVisualizerPlugin } from '../plugins/ik-path-visualizer-plugin';
import { IK_PATH_VISUALIZER_FEATURE } from './ik-path-visualizer.register';
import { pluginActivationCurrent } from './plugin-activation-current';

export function activate(viewer: RVViewer): void | false {
  if (!pluginActivationCurrent(viewer, IK_PATH_VISUALIZER_FEATURE)()) return false;
  if (!viewer.getPlugin(IK_PATH_VISUALIZER_FEATURE)) viewer.use(new IKPathVisualizerPlugin(), 'core');
}
