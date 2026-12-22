// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import type { ConnectInterfaceTypeDef } from './connect-store';

export const GROUP_ORDER = ['PLCs', 'Fieldbus & IT', 'Robotics', 'Tracking & simulation'] as const;
export const OTHER_GROUP = 'Other';

const RECENT_STORAGE_KEY = 'rv-connect-recent-interface-types';
const MAX_RECENT = 3;

export interface InterfaceCatalogSection {
  id: string;
  title: string;
  kind: 'recent' | 'group';
  rows: ConnectInterfaceTypeDef[];
}

/** A preset is a separate catalog row of the same worker type. */
export function interfaceCatalogKey(def: ConnectInterfaceTypeDef): string {
  return def.preset ? `${def.type}:${def.preset}` : def.type;
}

export function matchesQuery(def: ConnectInterfaceTypeDef, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = (def.keywords === undefined
    ? def.label
    : [def.label, def.type, ...def.keywords].join(' ')).toLowerCase();
  return terms.every(term => haystack.includes(term));
}

/** Keep the newest occurrence, discarding malformed storage values. */
function uniqueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((key): key is string =>
    typeof key === 'string' && key.trim().length > 0))];
}

export function buildSections(
  defs: ConnectInterfaceTypeDef[],
  query: string,
  recentKeys: string[],
): InterfaceCatalogSection[] {
  const sections: InterfaceCatalogSection[] = [];
  if (!query.trim()) {
    const byKey = new Map(defs.map(def => [interfaceCatalogKey(def), def]));
    const rows = uniqueKeys(recentKeys)
      .map(key => byKey.get(key))
      .filter((def): def is ConnectInterfaceTypeDef => def !== undefined)
      .slice(0, MAX_RECENT);
    if (rows.length) sections.push({ id: 'recent', title: 'Recently used', kind: 'recent', rows });
  }

  const groups = new Map<string, ConnectInterfaceTypeDef[]>();
  for (const def of defs) {
    if (!matchesQuery(def, query)) continue;
    const group = GROUP_ORDER.find(title => title === def.group) ?? OTHER_GROUP;
    const rows = groups.get(group) ?? [];
    rows.push(def);
    groups.set(group, rows);
  }
  for (const title of [...GROUP_ORDER, OTHER_GROUP]) {
    const rows = groups.get(title);
    if (!rows?.length) continue;
    sections.push({
      id: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      title,
      kind: 'group',
      rows,
    });
  }
  return sections;
}

/** Preserve visible order, including rows repeated in Recently used. */
export function flattenRows(sections: InterfaceCatalogSection[]): ConnectInterfaceTypeDef[] {
  return sections.flatMap(section => section.rows);
}

export function readRecentKeys(): string[] {
  try {
    const stored = readLocalStorage(RECENT_STORAGE_KEY);
    return stored === null ? [] : uniqueKeys(JSON.parse(stored)).slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export function pushRecentKey(key: string): void {
  if (!key.trim()) return;
  const keys = uniqueKeys([key, ...readRecentKeys()]).slice(0, MAX_RECENT);
  writeLocalStorage(RECENT_STORAGE_KEY, JSON.stringify(keys));
}
