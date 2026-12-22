// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser preference, independent of document history and the saved FPS cap. */
export type RenderingMode = 'full' | 'reduced' | 'off';
export const REDUCED_FRAME_INTERVAL_S = 0.2;
const STORAGE_KEY = 'rv-sim-rendering-settings';
export interface SimRenderingSettings { renderingMode: RenderingMode }

export function isRenderingMode(value: unknown): value is RenderingMode {
  return value === 'full' || value === 'reduced' || value === 'off';
}

export function parseStoredSimRenderingSettings(raw: string | null): SimRenderingSettings {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (value && typeof value === 'object' && 'renderingMode' in value && isRenderingMode(value.renderingMode)) {
      return { renderingMode: value.renderingMode };
    }
  } catch { /* invalid storage: use Full */ }
  return { renderingMode: 'full' };
}

function load(): SimRenderingSettings {
  try { return parseStoredSimRenderingSettings(localStorage.getItem(STORAGE_KEY)); }
  catch { return { renderingMode: 'full' }; }
}

let snapshot: Readonly<SimRenderingSettings> = load();
const listeners = new Set<() => void>();
export function getSimRenderingSettings(): Readonly<SimRenderingSettings> { return snapshot; }
export function setRenderingMode(mode: RenderingMode): void {
  if (!isRenderingMode(mode) || mode === snapshot.renderingMode) return;
  snapshot = { renderingMode: mode };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot)); }
  catch { /* unavailable storage: keep the in-memory preference */ }
  for (const cb of listeners) cb();
}
export function subscribeSimRenderingSettings(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
