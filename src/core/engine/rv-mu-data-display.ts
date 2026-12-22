// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MUDataJson, MUDataPath } from './rv-mu-data-doc-types';

/** Shared by the lazy label and inspector presentations. */
export function muDataSummary(value: MUDataJson | undefined): string {
  if (value === undefined) return '\u2014';
  if (Array.isArray(value)) return `[${value.length}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).length} keys}`;
  return String(value);
}

/** Segment comparison avoids collisions between quoted keys and path punctuation. */
export function muDataPathsTouch(left: MUDataPath, right: MUDataPath): boolean {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}
