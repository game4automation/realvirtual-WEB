// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { AgvScannerFieldPlugin } from '../plugins/agv-scanner-field-plugin';
import { AGV_SCANNER_FIELDS_FEATURE } from './agv-scanner-fields.register';
import { pluginActivationCurrent } from './plugin-activation-current';

export function activate(viewer: RVViewer): void | false {
  if (!pluginActivationCurrent(viewer, AGV_SCANNER_FIELDS_FEATURE)()) return false;
  if (!viewer.getPlugin(AGV_SCANNER_FIELDS_FEATURE)) viewer.use(new AgvScannerFieldPlugin(), 'core');
}
