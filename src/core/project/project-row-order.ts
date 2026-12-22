// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { WORKSPACE_DEFAULT_PROJECT_ID } from './rv-workspace-default';

/** Pin an eligible Browser project before sorting the rest. The same filter applies to every row. */
export function projectRowGroups<T extends { id: string }>(
  rows: readonly T[],
  compare?: (a: T, b: T) => number,
  matches?: (row: T) => boolean,
) {
  const pinned: T[] = [];
  const others: T[] = [];
  for (const row of rows) {
    (row.id === WORKSPACE_DEFAULT_PROJECT_ID ? pinned : others).push(row);
  }
  if (compare) others.sort(compare);
  return matches ? { pinned: pinned.filter(matches), others: others.filter(matches) } : { pinned, others };
}

/** Flat choosers have no section boundary between the pinned row and the remaining projects. */
export function orderProjectRows<T extends { id: string }>(
  rows: readonly T[],
  compare?: (a: T, b: T) => number,
  matches?: (row: T) => boolean,
): T[] {
  const { pinned, others } = projectRowGroups(rows, compare, matches);
  return pinned.concat(others);
}
