// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** rv-ODT refType is an OR of component types (plan-2410 P3).
 * Invalid metadata never widens a picker. Single strings retain their spelling. */
export function normalizeRefTypes(value: unknown): string[] {
  const types = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(types) || !types.length
      || !types.every((type): type is string => typeof type === 'string' && type.trim().length > 0)) return [];
  return [...new Set(types)];
}
