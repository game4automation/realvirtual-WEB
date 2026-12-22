// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createContext, useSyncExternalStore } from 'react';
export interface SettingsAnchor { sectionId: string; tabId: string; seq: number }
export const SettingsAnchorTab = createContext<string | null>(null);
let current: SettingsAnchor | null = null;
let sequence = 0;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
export const getSettingsAnchor = () => current;
export function clearSettingsAnchor(seq?: number) {
  if (seq !== undefined && current?.seq !== seq) return;
  current = null;
  listeners.forEach(cb => cb());
}
export function setSettingsAnchor(tabId: string, sectionId: string) {
  current = { tabId, sectionId, seq: ++sequence };
  listeners.forEach(cb => cb());
}
export const useSettingsAnchor = () => useSyncExternalStore(subscribe, getSettingsAnchor, getSettingsAnchor);
