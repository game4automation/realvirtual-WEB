// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { HOSTED_RELAY_URL } from '../multiuser/rv-mu-defaults';
import type { MultiuserTransport } from '../multiuser/rv-mu-join-gate';

const LS_KEY = 'rv-multiuser-settings';
export interface MultiuserSettings {
  v: 2;
  enabled: boolean;
  transport: MultiuserTransport;
  /** A proposal only; loading settings never joins a session. */
  relayUrl: string;
  displayName: string;
  role: 'follower' | 'observer';
  joinCode: string;
  hostedConsentGiven: boolean;
  /** Leader: the address guests reach this machine by, when CONNECT reports several (plan-2620). */
  lanAddress: string;
}

/** Whitelist fields so legacy auto-connect flags and write roles cannot survive. */
export function migrateMultiuserSettings(value: unknown): MultiuserSettings {
  const old = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const text = (key: string, fallback: string) => typeof old[key] === 'string' ? old[key] as string : fallback;
  const v2 = old.v === 2 || old.settingsVersion === 2;
  let relayUrl = text('relayUrl', HOSTED_RELAY_URL);
  let transport: MultiuserTransport = 'auto';
  if (v2 && ['auto', 'connect', 'same-machine', 'hosted'].includes(text('transport', ''))) {
    transport = old.transport as MultiuserTransport;
  } else if (!v2) {
    // Direct v1 servers remain editable proposals, with automatic local selection.
    if (old.connectionMode !== 'relay' && text('serverUrl', '').trim()) relayUrl = text('serverUrl', '');
    if (old.connectionMode === 'relay') transport = relayUrl === HOSTED_RELAY_URL ? 'hosted' : 'connect';
  }
  return {
    v: 2, enabled: typeof old.enabled === 'boolean' ? old.enabled : true,
    transport, relayUrl, displayName: text('displayName', 'Browser'),
    role: old.role === 'follower' ? 'follower' : 'observer', joinCode: text('joinCode', ''),
    hostedConsentGiven: v2 && old.hostedConsentGiven === true,
    lanAddress: text('lanAddress', ''),
  };
}

export function loadMultiuserSettings(): MultiuserSettings {
  let value: unknown;
  const raw = readLocalStorage(LS_KEY);
  try { value = raw ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  const settings = migrateMultiuserSettings(value);
  const serialized = JSON.stringify(settings);
  if (raw && raw !== serialized) writeLocalStorage(LS_KEY, serialized);
  return settings;
}

// ── Reactivity ──────────────────────────────────────────────────────────
// A tiny pub/sub so UI that depends on these settings (notably the activity-bar
// Multiuser button's visibility, driven by `enabled`) updates live when the
// Settings → Multiuser tab toggles them — no prop drilling needed.

const listeners = new Set<() => void>();
function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export function saveMultiuserSettings(settings: MultiuserSettings): void {
  writeLocalStorage(LS_KEY, JSON.stringify(migrateMultiuserSettings(settings)));
  for (const cb of listeners) cb();
}
export function useMultiuserEnabled(): boolean {
  return useSyncExternalStore(subscribe, () => loadMultiuserSettings().enabled);
}
