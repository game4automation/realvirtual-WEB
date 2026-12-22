// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { loadSet, persistCollapsed } from '../src/core/hmi/collapse';

describe('shared collapse persistence', () => {
  it('isolates stores and retains the cached set across toggles', () => {
    const section = 'collapse-test-section';
    const group = 'collapse-test-group';
    localStorage.setItem(section, '["existing"]');
    localStorage.setItem(group, '[]');
    const cached = loadSet(section);
    persistCollapsed(group, 'existing', true);
    persistCollapsed(section, 'new', true);
    persistCollapsed(section, 'existing', false);
    expect(loadSet(section)).toBe(cached);
    expect([...cached]).toEqual(['new']);
    expect(JSON.parse(localStorage.getItem(section)!)).toEqual(['new']);
    expect(JSON.parse(localStorage.getItem(group)!)).toEqual(['existing']);
  });

  it('recovers from malformed storage and persists subsequent toggles', () => {
    const key = 'collapse-test-malformed';
    localStorage.setItem(key, '{');
    expect(loadSet(key).size).toBe(0);
    persistCollapsed(key, 'entry', true);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['entry']);
    persistCollapsed(key, 'entry', false);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
  });
});
