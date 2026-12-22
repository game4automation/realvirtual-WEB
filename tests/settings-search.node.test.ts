// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { FIXED_SETTINGS_SEARCH } from '../src/core/hmi/settings/settings-search-index';
import { buildSettingsSearchItems, matchSettings } from '../src/core/hmi/settings/settings-search';
import { FIXED_SETTINGS_SECTIONS } from '../src/core/hmi/settings-sections';
const items = buildSettingsSearchItems(FIXED_SETTINGS_SECTIONS, FIXED_SETTINGS_SEARCH, []);
describe('settings search', () => {
  it('finds shadow, ssao and frame cap in their owning sections', () => {
    expect(matchSettings(items, 'SHADOW')[0].anchor).toBe('visual-lighting');
    expect(matchSettings(items, 'ssao').map(i => i.anchor)).toEqual(['visual-postfx']);
    expect(matchSettings(items, 'fps')[0].anchor).toBe('visual-display');
  });
  it('filters invisible tabs and finds plugin declarations', () => {
    expect(matchSettings(buildSettingsSearchItems(FIXED_SETTINGS_SECTIONS.filter(s => s.id !== 'visual'), FIXED_SETTINGS_SEARCH, []), 'shadow')).toEqual([]);
    const sections = [{ id: 'plugin:share', label: 'Sharing', group: 'connectivity' as const, order: 230 }];
    expect(matchSettings(buildSettingsSearchItems(sections, {}, [{ id: 'plugin:share', entry: { settingsSearch: [{ label: 'Share a model', anchor: 'sharing' }] } }]), 'share')[0].anchor).toBe('sharing');
    expect(buildSettingsSearchItems([], {}, [{ id: 'plugin:share', entry: { settingsSearch: [{ label: 'Share' }] } }])).toEqual([]);
  });
  it('ranks prefix, contains, keyword, then tab/group; caps at 30', () => {
    const sample = ['Else', 'A shadow', 'Shadow quality', 'Other'].map((label, i) => ({ label, tabId: 'visual', tabLabel: 'Shadow tab', groupLabel: 'View', keywords: i === 0 ? ['shadow'] : [] }));
    expect(matchSettings(sample, 'shadow').map(s => s.label)).toEqual(['Shadow quality', 'A shadow', 'Else', 'Other']);
    expect(matchSettings(Array.from({ length: 50 }, () => sample[0]), 'shadow')).toHaveLength(30);
    for (const q of ['', ' ', 's', ' s ']) expect(matchSettings(items, q)).toEqual([]);
    expect(matchSettings(items, 'view').length).toBeGreaterThan(0);
  });
});
