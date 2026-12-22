// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useSyncExternalStore } from 'react';

let active = false;
let search: (() => void) | null = null;
let releaseContext: (() => void | Promise<boolean>) | null = null;
const listeners = new Set<() => void>();

/** The existing hover-menu surface lends its search affordance to BottomBar. */
export const contextToolbarStore = {
  get active() { return active; },
  getSnapshot: () => active,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  setActive(next: boolean) {
    if (active === next) return;
    active = next;
    for (const fn of listeners) fn();
  },
  setOpenSearch(fn: (() => void) | null) { search = fn; },
  openSearch() { search?.(); },
  setRelease(fn: (() => void | Promise<boolean>) | null) { releaseContext = fn; },
  release() { return releaseContext?.(); },
};

export function useContextToolbarActive(): boolean {
  return useSyncExternalStore(contextToolbarStore.subscribe, contextToolbarStore.getSnapshot);
}
