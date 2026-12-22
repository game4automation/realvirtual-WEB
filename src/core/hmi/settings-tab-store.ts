// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * settings-tab-store — request the Settings panel to open on a section; the panel
 * consumes the request once. `requestSettingsTab(n)`: numeric values (fixed 0..13,
 * plugin 100 + index in `getSettingsTabs()`), translated by the panel.
 * `requestSettingsSection(id)`: stable ids (`'visual'`, `'plugin:<pluginId>'`).
 */

import { useSyncExternalStore } from 'react';
import { clearSettingsAnchor, setSettingsAnchor } from './settings-anchor-store';

/** A pending request: a numeric tab value or a stable section id (+ Phase-2 anchor). */
export interface SettingsSectionRequest {
  readonly value?: number;
  readonly id?: string;
  readonly anchor?: string;
}

let _request: SettingsSectionRequest | null = null;
const listeners = new Set<() => void>();

function set(request: SettingsSectionRequest): void {
  _request = request;
  for (const l of listeners) l();
}

export function requestSettingsTab(value: number): void {
  clearSettingsAnchor();
  set({ value });
}

export function requestSettingsSection(id: string, anchor?: string): void {
  clearSettingsAnchor();
  if (anchor !== undefined) setSettingsAnchor(id, anchor);
  set(anchor === undefined ? { id } : { id, anchor });
}

/** The pending numeric request, or null (also for a request by id). */
export function getRequestedSettingsTab(): number | null {
  return _request?.value ?? null;
}

export function getSettingsSectionRequest(): SettingsSectionRequest | null {
  return _request;
}

export function clearRequestedSettingsTab(): void {
  _request = null;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useRequestedSettingsTab(): number | null {
  return useSyncExternalStore(subscribe, getRequestedSettingsTab, getRequestedSettingsTab);
}

export function useSettingsSectionRequest(): SettingsSectionRequest | null {
  return useSyncExternalStore(subscribe, getSettingsSectionRequest, getSettingsSectionRequest);
}
