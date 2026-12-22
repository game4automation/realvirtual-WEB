// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const ADAPTIVE_QUALITY_FEATURE = 'adaptive-quality';
export const ADAPTIVE_QUALITY_GATE = 'visual.adaptiveQuality';
export const ADAPTIVE_QUALITY_SET_COMMAND = 'visual.adaptiveQuality.set';
export const ADAPTIVE_QUALITY_STATUS_COMMAND = 'visual.adaptiveQuality.status';

export interface AdaptiveQualityStatus {
  available: boolean;
  enabled: boolean;
  active: boolean;
  level: number;
  levers: string[];
  trigger: 'render-time' | 'render-bound' | null;
  cpuMsP95: number | null;
  budgetMs: number;
  suspendedBy: 'capture' | 'xr' | 'strategy' | 'paused' | null;
}

export interface AdaptiveQualityPluginAPI {
  readonly id: 'adaptive-quality';
  status(): AdaptiveQualityStatus;
}

/** Browser preference independent of visual presets and document history. */
const STORAGE_KEY = 'rv-adaptive-quality';
export interface AdaptiveQualitySettings { adaptiveQuality: boolean }

export function parseStoredAdaptiveQualitySettings(raw: string | null): AdaptiveQualitySettings {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (value && typeof value === 'object' && 'adaptiveQuality' in value && typeof value.adaptiveQuality === 'boolean') {
      return { adaptiveQuality: value.adaptiveQuality };
    }
  } catch { /* invalid storage: use the default */ }
  return { adaptiveQuality: true };
}

function load(): AdaptiveQualitySettings {
  try { return parseStoredAdaptiveQualitySettings(localStorage.getItem(STORAGE_KEY)); }
  catch { return { adaptiveQuality: true }; }
}

let snapshot: Readonly<AdaptiveQualitySettings> = load();
const listeners = new Set<() => void>();
export function getAdaptiveQualitySettings(): Readonly<AdaptiveQualitySettings> { return snapshot; }
export function setAdaptiveQuality(enabled: boolean): void {
  if (typeof enabled !== 'boolean' || enabled === snapshot.adaptiveQuality) return;
  snapshot = { adaptiveQuality: enabled };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot)); }
  catch { /* unavailable storage: keep the in-memory preference */ }
  for (const cb of listeners) cb();
}
export function subscribeAdaptiveQualitySettings(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
