// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { slotEntryKeys } from '../src/core/hmi/slot-entry-keys';
import type { UISlotEntry } from '../src/core/rv-ui-plugin';

function entry(slotKey?: string): UISlotEntry {
  return { slot: 'overlay', component: () => null, slotKey };
}

describe('slotEntryKeys', () => {
  it('keeps stable identities when entries are inserted or removed in front', () => {
    const entries: readonly UISlotEntry[] = [entry('persistent:overlay:0'), entry('persistent:overlay:1')];
    const before = slotEntryKeys(entries);
    const withFront = [entry('front:overlay:0'), ...entries];
    expect(slotEntryKeys(withFront)).toEqual(['front:overlay:0', ...before]);
    expect(slotEntryKeys(withFront.slice(1))).toEqual(before);
  });

  it('falls back to the index in the full input list and preserves an empty slotKey', () => {
    expect(slotEntryKeys([entry(), entry('stable'), entry(), entry('')])).toEqual(['idx:0', 'stable', 'idx:2', '']);
    expect(slotEntryKeys([])).toEqual([]);
  });

  it('suffixes repeated keys with their occurrence count', () => {
    const entries = [entry('same'), entry('other'), entry('same'), entry('same'), entry('other')];
    expect(slotEntryKeys(entries)).toEqual(['same', 'other', 'same#1', 'same#2', 'other#1']);
    expect(slotEntryKeys([entry('same')])).toEqual(['same']);
    expect(slotEntryKeys([entry(), entry('idx:0')])).toEqual(['idx:0', 'idx:0#1']);
  });
});
