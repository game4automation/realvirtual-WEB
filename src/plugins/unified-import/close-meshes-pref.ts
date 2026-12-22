// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The remembered "Close meshes" import choice (plan-783) — read by the import dialog
 * and the STEP canvas drop, so both editor import routes follow the same setting.
 * Default ON. Never read inside a command's `resolveArgs` (which must stay pure).
 */

import { readLocalStorage, writeLocalStorage } from '../../core/rv-safe-storage';

export const CLOSE_MESHES_KEY = 'rv.import.closeMeshes';

/** The remembered choice; true when nothing is stored or storage is unavailable. */
export function loadCloseMeshesPref(): boolean {
  try {
    const v = readLocalStorage(CLOSE_MESHES_KEY);
    return !(v === '0' || v === 'false' || v === 'off');
  } catch {
    return true;
  }
}

/** Remembers the choice (best effort). */
export function saveCloseMeshesPref(value: boolean): void {
  try { writeLocalStorage(CLOSE_MESHES_KEY, value ? '1' : '0'); } catch { /* storage unavailable */ }
}
