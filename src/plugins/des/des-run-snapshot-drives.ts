// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVDrive } from '../../core/engine/rv-drive';
import type { RunnerInstance } from './des-runner';

/** Called in instance order; preserve each component's drive order and identity. */
export function appendInstanceSnapshotDrives(out: RVDrive[], inst: RunnerInstance): void {
  for (const drive of inst.adapter.drives) out.push(drive);
  for (const drive of inst.def.des?.snapshotDrives?.(inst.self) ?? []) {
    if (!out.includes(drive)) out.push(drive);
  }
}
