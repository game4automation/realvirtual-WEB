// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Rebase stale whole-manifest writes onto disk (review 3b).
 * Start with current; apply only JSON-different top-level keys and row fields,
 * deleting fields absent in next. Rows use id, falling back to path: remove
 * deleted rows, never resurrect changed rows deleted on disk, and append new
 * rows in next's order (overlay next's fields if already present on disk).
 * Untouched rows and unknown fields retain current's values.
 */
import type { RvDocumentEntry, RvProject } from './rv-project-types';

function mergeFields<T extends Record<string, unknown>>(base: T, next: T, current: T): T {
  const result = { ...current };
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
    if (JSON.stringify(base[key]) === JSON.stringify(next[key])) continue;
    if (Object.hasOwn(next, key)) result[key as keyof T] = next[key as keyof T];
    else delete result[key];
  }
  return result;
}

const rowKey = (row: RvDocumentEntry): string => row.id || row.path;

export function mergeManifestChange(base: RvProject, next: RvProject, current: RvProject): RvProject {
  const { documents: baseRows = [], ...baseFields } = base;
  const { documents: nextRows = [], ...nextFields } = next;
  const result = mergeFields(baseFields, nextFields, current) as RvProject;
  const before = new Map(baseRows.map(row => [rowKey(row), row]));
  const after = new Map(nextRows.map(row => [rowKey(row), row]));
  const present = new Set((current.documents ?? []).map(rowKey));
  result.documents = (current.documents ?? []).flatMap(row => {
    const key = rowKey(row);
    const old = before.get(key);
    const changed = after.get(key);
    if (old && !changed) return [];
    if (!changed) return [row];
    return [old ? mergeFields(old, changed, row) : { ...row, ...changed }];
  });
  for (const row of nextRows) {
    const key = rowKey(row);
    if (!before.has(key) && !present.has(key)) {
      result.documents.push({ ...row });
      present.add(key);
    }
  }
  return result;
}
