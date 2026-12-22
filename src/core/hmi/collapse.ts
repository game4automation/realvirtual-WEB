// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';

/** Module-level caches to avoid re-parsing localStorage on every toggle. */
const cache = new Map<string, Set<string>>();
export function loadSet(ls: string) {
  let set = cache.get(ls);
  if (!set) {
    try { set = new Set(JSON.parse(readLocalStorage(ls) ?? '[]') as string[]); }
    catch { set = new Set(); }
    cache.set(ls, set);
  }
  return set;
}
export function persistCollapsed(ls: string, key: string, collapsed: boolean) {
  const set = loadSet(ls);
  collapsed ? set.add(key) : set.delete(key);
  writeLocalStorage(ls, JSON.stringify([...set]));
}

