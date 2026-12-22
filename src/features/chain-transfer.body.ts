// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import behavior from '../behaviors/ChainTransfer';
import { MaterialFlowBehaviorPlugin } from './material-flow-behavior-plugin';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('chain-transfer')) viewer.use(new MaterialFlowBehaviorPlugin('chain-transfer', 'ChainTransferUnit', behavior), 'core');
}
