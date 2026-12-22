// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { getDiagnosticsEntries, subscribeDiagnosticsEntries } from './rv-diagnostics-collector';

const STORAGE_KEY = 'rv-diagnostics-last-seen';
let openedAt = 0;
try {
  const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as { openedAt?: number } | null;
  if (typeof stored?.openedAt === 'number' && Number.isFinite(stored.openedAt)) openedAt = stored.openedAt;
} catch { /* Storage may be unavailable in an embedded viewer. */ }

const errors = getDiagnosticsEntries().filter(entry => entry.lvl === 'error');
let errorCount = errors.length;
let seenCount = errors.filter(entry => Date.parse(entry.t) <= openedAt).length;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

subscribeDiagnosticsEntries(entry => {
  if (entry.lvl !== 'error') return;
  errorCount++;
  notify();
});

/** Counts stay monotonic even when the collector prunes its rolling buffer. */
export function markDiagnosticsSeen(): void {
  seenCount = errorCount;
  openedAt = Date.now();
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ openedAt, count: seenCount })); }
  catch { /* The in-memory mark still works without storage. */ }
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useUnreadDiagnostics(): boolean {
  return useSyncExternalStore(subscribe, () => errorCount > seenCount);
}
