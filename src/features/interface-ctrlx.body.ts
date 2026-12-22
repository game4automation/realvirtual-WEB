// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { InterfaceManager } from '../interfaces/interface-manager';
import { CtrlXInterface } from '../interfaces/ctrlx-interface';

/** Register the factory idempotently; importing this module does not register it. */
export function activate(viewer: RVViewer): void {
  viewer.getPlugin<InterfaceManager>('interface-manager')?.registerFactory('ctrlx', () => new CtrlXInterface());
}
