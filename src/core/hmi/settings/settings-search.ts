// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SettingsSearchEntry } from '../../rv-ui-plugin';
import type { SettingsNavItem } from '../settings-sections';
import { SETTINGS_GROUPS } from '../settings-sections';
export interface SettingsSearchItem extends SettingsSearchEntry { tabId: string; tabLabel: string; groupLabel: string }
export function buildSettingsSearchItems(visibleSections: readonly SettingsNavItem[], fixedIndex: Readonly<Record<string, readonly SettingsSearchEntry[]>>, pluginEntries: readonly { id: string; entry: { settingsSearch?: readonly SettingsSearchEntry[] } }[]): SettingsSearchItem[] {
  return visibleSections.flatMap(tab => {
    const entries = fixedIndex[tab.id] ?? pluginEntries.find(p => p.id === tab.id)?.entry.settingsSearch ?? [];
    return [{ ...entries.find(e => !e.anchor), label: tab.label }, ...entries.filter(e => e.anchor)].map(e => ({ ...e, tabId: tab.id, tabLabel: tab.label, groupLabel: SETTINGS_GROUPS.find(g => g.id === tab.group)?.label ?? 'More' }));
  });
}
export function matchSettings(items: readonly SettingsSearchItem[], query: string): SettingsSearchItem[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  return items.map((item, index) => {
    const label = item.label.toLowerCase();
    const rank = label.startsWith(q) ? 0 : label.includes(q) ? 1 : item.keywords?.some(k => k.toLowerCase().includes(q)) ? 2 : `${item.tabLabel} ${item.groupLabel}`.toLowerCase().includes(q) ? 3 : 4;
    return { item, rank, index };
  }).filter(r => r.rank < 4).sort((a,b) => a.rank - b.rank || a.index - b.index).slice(0,30).map(r => r.item);
}
