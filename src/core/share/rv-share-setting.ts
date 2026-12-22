// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getAppConfig } from '../rv-app-config';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';

export const SHARE_SETTING_LABEL = 'Enable model sharing';
export const SHARE_DISABLED_REASON = 'Sharing is disabled in settings';
export const SHARE_ADMIN_DISABLED_REASON = 'Sharing is disabled by your administrator';
export const SHARE_ADMIN_HINT = 'Disabled by your administrator';

const KEY = 'rv-share-enabled';
const OFF = Object.freeze({ enabled: false, locked: false });
const ON = Object.freeze({ enabled: true, locked: false });
const LOCKED = Object.freeze({ enabled: false, locked: true });
const listeners = new Set<() => void>();

/** Stable snapshots for useSyncExternalStore; deployment policy wins over user choice. */
export function shareSettingState(): { readonly enabled: boolean; readonly locked: boolean } {
  const policy = getAppConfig().share;
  if (policy?.allowed === false) return LOCKED;
  const stored = readLocalStorage(KEY);
  return (stored === '1' || (stored !== '0' && policy?.default === true)) ? ON : OFF;
}

export function setShareEnabled(on: boolean): void {
  if (shareSettingState().locked) return;
  writeLocalStorage(KEY, on ? '1' : '0');
  for (const cb of listeners) cb();
}

function onStorage(event: StorageEvent): void {
  if (event.key === KEY || event.key === null) for (const cb of listeners) cb();
}

export function subscribeShareSetting(cb: () => void): () => void {
  if (listeners.size === 0 && typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function shareRefusal(): string | null {
  const state = shareSettingState();
  return state.enabled ? null : state.locked ? SHARE_ADMIN_DISABLED_REASON : SHARE_DISABLED_REASON;
}
