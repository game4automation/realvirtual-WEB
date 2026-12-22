// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import '../core/engine/rv-source';
import behavior from '../behaviors/Source';
import { MaterialFlowBehaviorPlugin } from './material-flow-behavior-plugin';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('source')) viewer.use(new MaterialFlowBehaviorPlugin('source', 'Source', behavior), 'core');
}
