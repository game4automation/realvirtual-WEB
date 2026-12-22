// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { normalizeShowcase, parseShowcase } from '../src/core/project/rv-showcase';
describe('Showcase metadata', () => {
  it('defaults and trims without changing input', () => {
    const raw = { Category: 'robotics', TryThis: ['  Move the robot  '] };
    expect(normalizeShowcase(raw)).toEqual({ Category: 'robotics', Order: 100, Featured: false, TryThis: ['Move the robot'] });
    expect(raw.TryThis[0]).toBe('  Move the robot  ');
    expect(parseShowcase({ Showcase: raw })).toEqual(normalizeShowcase(raw));
    expect(parseShowcase({})).toBeNull();
  });
  it('rejects unknown categories, invalid orders and invalid text lists', () => {
    for (const raw of [{ Category: 'unknown' }, { Order: -1 }, { Order: 1.2 }, { Order: 10000 },
      { TryThis: ['a','b','c','d'] }, { TryThis: [' '] }, { TryThis: ['a'.repeat(121)] }, { Featured: 1 }]) {
      expect(normalizeShowcase(raw)).toBeNull();
    }
  });
});
