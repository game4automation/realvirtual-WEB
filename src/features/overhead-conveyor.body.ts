// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import behavior from '../behaviors/OverheadConveyor';
import { MaterialFlowBehaviorPlugin } from './material-flow-behavior-plugin';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('overhead-conveyor')) viewer.use(new MaterialFlowBehaviorPlugin('overhead-conveyor', 'OverheadConveyor', behavior), 'core');
}
