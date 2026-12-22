// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { MultiuserPlugin } from '../plugins/multiuser-plugin';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('multiuser')) viewer.use(new MultiuserPlugin(), 'core');
}
