// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Infrastructure limit in UTF-16 code units. */
export const SIGNAL_TEXT_HARD_LIMIT = 4096;

/** Clamp text without splitting a UTF-16 surrogate pair. */
export function clampText(value: string, maxUnits: number): { value: string; truncated: boolean } {
  let limit = maxUnits > 0 ? Math.min(Math.floor(maxUnits), SIGNAL_TEXT_HARD_LIMIT) : SIGNAL_TEXT_HARD_LIMIT;
  if (value.length <= limit) return { value, truncated: false };
  const before = value.charCodeAt(limit - 1);
  const after = value.charCodeAt(limit);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) limit--;
  return { value: value.slice(0, limit), truncated: true };
}
