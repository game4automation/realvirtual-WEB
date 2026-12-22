// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * settings-sections — groups, built-in sections and stable addressing of the
 * Settings side navigation (plan-2320). Visibility is NOT here (SettingsPanel keeps
 * today's rules; a group never changes visibility). Eager: data + pure functions.
 */

import type { SettingsTabId } from '../rv-app-config';
import type { UISlotEntry } from '../rv-ui-plugin';
import { isReleased } from '../rv-release-gate';

/** Well-known navigation groups. A plugin names one in its slot entry's `group`. */
export const SETTINGS_GROUP = {
  view: 'view', input: 'input', connectivity: 'connectivity', simulation: 'simulation',
  model: 'model', ai: 'ai', project: 'project', more: 'more', developer: 'developer', help: 'help',
} as const;
export type SettingsGroupId = typeof SETTINGS_GROUP[keyof typeof SETTINGS_GROUP];

/** Rank + English header label, in display order. */
export const SETTINGS_GROUPS: readonly { readonly id: SettingsGroupId; readonly label: string }[] = [
  { id: 'view', label: 'View' }, { id: 'input', label: 'Input' },
  { id: 'connectivity', label: 'Connectivity' }, { id: 'simulation', label: 'Simulation' },
  { id: 'model', label: 'Model' }, { id: 'ai', label: 'AI' }, { id: 'project', label: 'Project' }, { id: 'more', label: 'More' },
  { id: 'developer', label: 'Developer' }, { id: 'help', label: 'Help' },
];

/** Id of a built-in section: the lock id (`isTabLocked`) and the persisted id. */
export type FixedSettingsId =
  | Extract<SettingsTabId, 'visual' | 'mouse' | 'simulation' | 'interfaces' | 'multiuser' | 'mcp' | 'groups' | 'model' | 'devtools' | 'tests'>
  | 'document'
  | 'security'
  | 'help';

/** One built-in tab. `value` = its numeric tab value (stable, never renumbered). */
export interface FixedSettingsSection {
  readonly id: FixedSettingsId;
  readonly value: number;
  readonly label: string;
  readonly group: SettingsGroupId;
  readonly order: number;
}

// Order scale for plugin authors (`order` of the slot entry; default 500). It sorts
// WITHIN a group; the group rank above decides where the group sits:
//   100-199 viewing/input (Visual 100, Start View 110, Mouse & Touch 120)
//   200-299 runtime        (Simulation 200, Interfaces 210, Multiuser 220, AI 230, Sharing 230)
//   300-399 project/data   (Groups 300, Backup 310)
//   400-799 devices & add-ons (SpaceMouse 400, Stereo 3D 410)
//   800+    admin/developer (Features 800, Dev Tools 900, Tests 910, Help & diagnostics 990)
export const FIXED_SETTINGS_SECTIONS: readonly FixedSettingsSection[] = [
  ...(isReleased('modelSettings.topNode') ? [{ id: 'document', value: 15, label: 'Model', group: 'model', order: 250 } as const] : []),
  { id: 'visual', value: 1, label: 'Visual', group: 'view', order: 100 },
  { id: 'mouse', value: 9, label: 'Mouse & Touch', group: 'input', order: 120 },
  { id: 'interfaces', value: 3, label: 'Interfaces', group: 'connectivity', order: 210 },
  { id: 'multiuser', value: 4, label: 'Multiuser', group: 'connectivity', order: 220 },
  { id: 'simulation', value: 12, label: 'Simulation', group: 'simulation', order: 200 },
  { id: 'mcp', value: 5, label: 'AI', group: 'ai', order: 230 },
  { id: 'groups', value: 8, label: 'Groups', group: 'project', order: 300 },
  { id: 'model', value: 0, label: 'Backup', group: 'project', order: 310 },
  { id: 'devtools', value: 6, label: 'Dev Tools', group: 'developer', order: 900 },
  { id: 'tests', value: 7, label: 'Tests', group: 'developer', order: 910 },
  { id: 'security', value: 14, label: 'Security', group: 'more', order: 810 },
  { id: 'help', value: 13, label: 'Help & diagnostics', group: 'help', order: 990 },
];

/** First numeric value of plugin sections: `100 + i` addresses `getSettingsTabs()[i]`. */
export const PLUGIN_SETTINGS_VALUE_OFFSET = 100;

const KNOWN_GROUPS = new Set<string>(SETTINGS_GROUPS.map(g => g.id));
const warnedUnknownGroup = new Set<string>();

/** The navigation group of a plugin settings tab: its `group` if well-known, else 'more'. */
export function settingsGroupOf(group: string | undefined, pluginId?: string): SettingsGroupId {
  if (group === undefined) return 'more';
  if (KNOWN_GROUPS.has(group)) return group as SettingsGroupId;
  const key = pluginId ?? group;
  if (import.meta.env.DEV && !warnedUnknownGroup.has(key)) {
    warnedUnknownGroup.add(key);
    console.warn(`[settings] plugin "${pluginId ?? '?'}" names unknown settings group "${group}" — shown under More.`);
  }
  return 'more';
}

/** Anything that lists the registered settings-tab entries (the UI registry). */
export interface SettingsTabSource {
  getSettingsTabs(): UISlotEntry[];
}

/** Declaration index within the plugin's own `slots` array, from the registry's `slotKey`. */
function declarationIndex(entry: UISlotEntry): number {
  const key = entry.slotKey;
  if (!key) return 0;
  const n = Number(key.slice(key.lastIndexOf(':') + 1));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Stable section id of a plugin settings tab (plan-2320 2.5): the plugin's first
 * settings-tab declaration (lowest `slots` index; order and visibility do not matter)
 * is `plugin:<id>`, further ones `plugin:<id>#<index>`. `all` = UNFILTERED list.
 */
export function pluginSectionId(entry: UISlotEntry, all: readonly UISlotEntry[]): string {
  if (entry.pluginId === undefined) {
    return `plugin:${entry.label ?? all.indexOf(entry)}`;
  }
  const own = declarationIndex(entry);
  let first = own;
  for (const other of all) {
    if (other.pluginId === entry.pluginId) first = Math.min(first, declarationIndex(other));
  }
  return own === first ? `plugin:${entry.pluginId}` : `plugin:${entry.pluginId}#${own}`;
}

/** Section id of a numeric request: `n < 100` fixed, `100 + i` = i-th UNFILTERED entry. */
export function resolveSettingsValue(value: number, registry: SettingsTabSource): string | null {
  if (value < PLUGIN_SETTINGS_VALUE_OFFSET) {
    return FIXED_SETTINGS_SECTIONS.find(s => s.value === value)?.id ?? null;
  }
  const all = registry.getSettingsTabs();
  const entry = all[value - PLUGIN_SETTINGS_VALUE_OFFSET];
  return entry ? pluginSectionId(entry, all) : null;
}

/** One navigation entry (a fixed section or a plugin tab) that is visible right now. */
export interface SettingsNavItem {
  readonly id: string;
  readonly label: string;
  readonly group: SettingsGroupId;
  readonly order: number;
}

/** A rendered group: header-less when it holds a single item (plan-2320 decision). */
export interface SettingsNavGroup {
  readonly id: SettingsGroupId;
  readonly label: string;
  readonly showHeader: boolean;
  readonly items: readonly SettingsNavItem[];
}

/** Visible items by group rank, then `order` (stable); empty groups are left out. */
export function groupSettingsItems(items: readonly SettingsNavItem[]): SettingsNavGroup[] {
  const out: SettingsNavGroup[] = [];
  for (const g of SETTINGS_GROUPS) {
    const members = items.filter(i => i.group === g.id).sort((a, b) => a.order - b.order);
    if (members.length > 0) out.push({ id: g.id, label: g.label, showHeader: members.length > 1, items: members });
  }
  return out;
}
