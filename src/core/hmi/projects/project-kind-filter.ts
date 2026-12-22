// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RvProjectKind } from '../../project/rv-project-types';
import { readLocalStorage, writeLocalStorage } from '../../rv-safe-storage';

/** Only operator-selectable kinds have labels, badges and filter chips. */
export type SelectableProjectKind = Exclude<RvProjectKind, 'examples'>;
export const PROJECT_KIND_LABELS: Record<SelectableProjectKind, string> = {
  library: 'Library', customer: 'Customer', demo: 'Demo', internal: 'Internal',
};
export const PROJECT_KIND_OPTIONS = Object.keys(PROJECT_KIND_LABELS) as SelectableProjectKind[];
export type KindSelection = readonly (SelectableProjectKind | null)[];
export type KindCounts = Record<SelectableProjectKind | 'none', number>;
export const KIND_FILTER_STORAGE_KEY = 'rv-projects/kind-filter';

/** Unknown and absent values belong to No kind; raw manifest values stay untouched. */
export function normalizeKind(raw: unknown): SelectableProjectKind | null {
  return typeof raw === 'string' && PROJECT_KIND_OPTIONS.includes(raw as SelectableProjectKind)
    ? raw as SelectableProjectKind : null;
}

export function countKinds(rows: readonly { kind?: unknown }[]): KindCounts {
  const counts: KindCounts = { library: 0, customer: 0, demo: 0, internal: 0, none: 0 };
  for (const row of rows) counts[normalizeKind(row.kind) ?? 'none']++;
  return counts;
}

/** MCP also addresses technical kinds, which the UI displays neutrally. */
export function manifestKind(raw: unknown): RvProjectKind | null {
  return raw === 'examples' ? raw : normalizeKind(raw);
}

/** An empty selection is All. */
export function filterRows<T extends { kind?: unknown }>(rows: readonly T[], selection: KindSelection): T[] {
  return selection.length === 0 ? [...rows] : rows.filter(row => selection.includes(normalizeKind(row.kind)));
}

export function chipsVisible(counts: KindCounts): boolean {
  return Object.values(counts).filter(n => n > 0).length >= 2;
}

export function readKindSelection(): KindSelection {
  try {
    const value: unknown = JSON.parse(readLocalStorage(KIND_FILTER_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((v): v is SelectableProjectKind | null => v === null || normalizeKind(v) !== null))];
  } catch { return []; }
}

export function writeKindSelection(selection: KindSelection): void {
  writeLocalStorage(KIND_FILTER_STORAGE_KEY, JSON.stringify(selection));
}
