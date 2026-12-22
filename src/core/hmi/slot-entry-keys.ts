// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { UISlotEntry } from '../rv-ui-plugin';

/** Compute keys over the full slot list before filtering entries by visibility. */
export function slotEntryKeys(entries: readonly UISlotEntry[]): string[] {
  const seenKeys = new Map<string, number>();
  return entries.map((entry, i) => {
    const base = entry.slotKey ?? `idx:${i}`;
    const seen = seenKeys.get(base) ?? 0;
    seenKeys.set(base, seen + 1);
    return seen === 0 ? base : `${base}#${seen}`;
  });
}
