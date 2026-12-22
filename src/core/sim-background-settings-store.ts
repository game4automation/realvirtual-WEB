// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Viewer preference *Keep simulating in background* (plan-2330 F7).
 *
 * A browser preference, independent of the loaded model (like drop detection):
 * on (default) = a dedicated worker keeps the simulation running while the tab
 * is hidden or the window is covered; off = today's behaviour, the simulation
 * pauses with the rendering. Not a document edit, never an undo step, never a
 * macro line (commands-mcp 3/6); a registered command for it follows in
 * plan-2330 Phase 2.
 */
const STORAGE_KEY = 'rv-sim-background-settings';

export interface SimBackgroundSettings { keepSimulatingInBackground: boolean }

export function parseStoredSimBackgroundSettings(raw: string | null): SimBackgroundSettings {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (value && typeof value === 'object' && 'keepSimulatingInBackground' in value
      && typeof value.keepSimulatingInBackground === 'boolean') {
      return { keepSimulatingInBackground: value.keepSimulatingInBackground };
    }
  } catch { /* malformed storage: use default */ }
  return { keepSimulatingInBackground: true };
}

function load(): SimBackgroundSettings {
  try { return parseStoredSimBackgroundSettings(localStorage.getItem(STORAGE_KEY)); }
  catch { return { keepSimulatingInBackground: true }; }
}

let snapshot: Readonly<SimBackgroundSettings> = load();
const listeners = new Set<() => void>();

export function getSimBackgroundSettings(): Readonly<SimBackgroundSettings> { return snapshot; }

export function setKeepSimulatingInBackground(enabled: boolean): void {
  if (typeof enabled !== 'boolean' || enabled === snapshot.keepSimulatingInBackground) return;
  snapshot = { keepSimulatingInBackground: enabled };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot)); }
  catch { /* unavailable storage / quota: keep the in-memory preference */ }
  for (const cb of listeners) cb();
}

export function subscribeSimBackgroundSettings(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
