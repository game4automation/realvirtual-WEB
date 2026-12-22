// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import '../core/engine/rv-sink';
import behavior from '../behaviors/Sink';
import { MaterialFlowBehaviorPlugin } from './material-flow-behavior-plugin';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('sink')) viewer.use(new MaterialFlowBehaviorPlugin('sink', 'Sink', behavior), 'core');
}
