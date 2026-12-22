// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';

export interface PanelGeometry { x: number; y: number; w: number; h: number }
export interface PanelGeometryUpdate { rect?: readonly number[]; pos?: readonly number[]; collapsed?: boolean }
const listeners = new Map<string, Set<(update: PanelGeometryUpdate) => void>>();
const LS_PREFIX = 'rv-panel-geo:';
const LS_COLLAPSED_PREFIX = 'rv-panel-collapsed:';
const LS_ORIENTATION_PREFIX = 'rv-panel-orientation:';
export const LS_ZOOM_PREFIX = 'rv-panel-zoom:';

/** Move what a window stored under its title key to its panelId key, once. */
export function migratePanelKeys(from: string, to: string): void {
  for (const p of [LS_PREFIX, LS_COLLAPSED_PREFIX, LS_ORIENTATION_PREFIX]) {
    try {
      const old = readLocalStorage(p + from);
      if (old === null) continue;
      // Storage full: keep the old key for the next attempt.
      if (readLocalStorage(p + to) !== null || writeLocalStorage(p + to, old)) removeLocalStorage(p + from);
    } catch { /* unavailable */ }
  }
}

export function loadPanelGeometry(panelId: string): PanelGeometry | null {
  try {
    const raw = readLocalStorage(LS_PREFIX + panelId);
    if (!raw) return null;
    const g = JSON.parse(raw) as PanelGeometry;
    if ([g.x, g.y, g.w, g.h].every(v => typeof v === 'number' && Number.isFinite(v))
      && g.w > 0 && g.h > 0) return g;
  } catch { /* corrupt entry or storage unavailable */ }
  return null;
}

export function savePanelGeometry(panelId: string, geo: PanelGeometry): void {
  if (pending.has(panelId)) {
    const previous = pending.get(panelId)!;
    pending.set(panelId, { ...previous, pos: undefined, rect: [geo.x, geo.y, geo.w, geo.h] });
  }
  try { writeLocalStorage(LS_PREFIX + panelId, JSON.stringify(geo)); } catch { /* unavailable */ }
}

export function loadPanelZoom(panelId: string): number | null {
  try {
    const z = Number(readLocalStorage(LS_ZOOM_PREFIX + panelId));
    if (Number.isFinite(z) && z > 0) return z;
  } catch { /* unavailable */ }
  return null;
}

export function loadPanelCollapsed(panelId: string): boolean | null {
  try {
    const raw = readLocalStorage(LS_COLLAPSED_PREFIX + panelId);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch { /* unavailable */ }
  return null;
}

export function savePanelCollapsed(panelId: string, collapsed: boolean): void {
  if (pending.has(panelId)) pending.set(panelId, { ...pending.get(panelId), collapsed });
  writeLocalStorage(LS_COLLAPSED_PREFIX + panelId, collapsed ? '1' : '0');
}

/** Only explicit choices are stored. Missing or invalid entries follow the panel shape. */
export function loadPanelOrientation(panelId: string): 'row' | 'column' | null {
  try {
    const raw = readLocalStorage(LS_ORIENTATION_PREFIX + panelId);
    if (raw === 'row' || raw === 'column') return raw;
  } catch { /* unavailable */ }
  return null;
}

export function savePanelOrientation(panelId: string, orientation: 'row' | 'column'): void {
  writeLocalStorage(LS_ORIENTATION_PREFIX + panelId, orientation);
}

/** Command updates reach mounted panels even when browser storage is disabled. */
export function setPanelGeometry(panelId: string, rect: readonly number[]): void {
  const [x, y, w, h] = rect;
  pending.set(panelId, { ...pending.get(panelId), rect: [...rect], pos: undefined });
  savePanelGeometry(panelId, { x, y, w, h });
  for (const fn of listeners.get(panelId) ?? []) fn({ rect: [x, y, w, h] });
}

export function setPanelCollapsed(panelId: string, collapsed: boolean): void {
  pending.set(panelId, { ...pending.get(panelId), collapsed });
  savePanelCollapsed(panelId, collapsed);
  for (const fn of listeners.get(panelId) ?? []) fn({ collapsed });
}

export function subscribePanelGeometry(panelId: string, fn: (update: PanelGeometryUpdate) => void): () => void {
  let set = listeners.get(panelId);
  if (!set) { set = new Set(); listeners.set(panelId, set); }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(panelId);
  };
}

export interface PanelState { defaultSize?: { w: number; h: number }; open: boolean; rect: PanelGeometry | null; collapsed: boolean }
const states = new Map<string, PanelState>();
const stateListeners = new Set<() => void>();
const pending = new Map<string, PanelGeometryUpdate>();
const CLOSED_PANEL_STATE: PanelState = { open: false, rect: null, collapsed: false };
export const getPanelState = (id: string): PanelState => states.get(id) ?? CLOSED_PANEL_STATE;
export const getPanelGeometryUpdate = (id: string): PanelGeometryUpdate | undefined => pending.get(id);
export function publishPanelState(id: string, state: PanelState): void {
  const prev = states.get(id);
  if (!state.open && !state.rect && prev?.rect) {
    state = { ...state, rect: prev.rect, defaultSize: state.defaultSize ?? prev.defaultSize };
  }
  if (JSON.stringify(prev) === JSON.stringify(state)) return;
  states.set(id, state);
  for (const fn of stateListeners) fn();
}
export function subscribePanelState(fn: () => void): () => void {
  stateListeners.add(fn);
  return () => { stateListeners.delete(fn); };
}
export function setPanelPosition(id: string, pos: readonly number[]): void {
  const next = { ...pending.get(id), pos: [...pos], rect: undefined };
  pending.set(id, next);
  for (const fn of listeners.get(id) ?? []) fn({ pos });
}
