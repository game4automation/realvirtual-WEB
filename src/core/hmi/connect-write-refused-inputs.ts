// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalStore } from '../engine/rv-signal-store';
import { isFollowerModeActive } from '../engine/rv-follower-flag';

export function connectTabMayWrite(seat: { supported: boolean; mine: boolean; failClosed: boolean }, leaseOk: boolean): boolean {
  if (isFollowerModeActive()) return false;
  return (!seat.supported || seat.mine) && !seat.failClosed && leaseOk;
}
export function countModelPlcInputs(store: Pick<SignalStore, 'getAll' | 'getPath' | 'getType'> | null | undefined): number {
  if (!store) return 0;
  let count = 0;
  for (const name of store.getAll().keys()) {
    const path = store.getPath(name);
    if (path && !path.startsWith('__iface__/') && store.getType(name)?.includes('PLCInput')) count++;
  }
  return count;
}
