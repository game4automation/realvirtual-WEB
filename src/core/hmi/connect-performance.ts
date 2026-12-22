// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Gateway performance level for the signal transport (plan-2359). Wire contract: connect-performance-command.ts.

import { createStore } from './create-store';

export type ConnectPerformanceLevel = 'Low' | 'High' | 'Realtime';

export interface ConnectPerformanceState {
  level: ConnectPerformanceLevel;
  /** The gateway reported the field. */
  supported: boolean;
  /** Last applied settings_changed revision, apart from the config revision. */
  settingsRevision: number;
}

const INITIAL: ConnectPerformanceState = { level: 'Low', supported: false, settingsRevision: -1 };
const state = createStore<ConnectPerformanceState>(INITIAL);

/** A string is known to the gateway; unknown values read as Low. */
export function normalizeConnectPerformance(raw: unknown): { level: ConnectPerformanceLevel; supported: boolean } {
  if (typeof raw !== 'string') return { level: 'Low', supported: false };
  const v = raw.trim().toLowerCase();
  return { level: v === 'high' ? 'High' : v === 'realtime' ? 'Realtime' : 'Low', supported: true };
}

export const getConnectPerformance = state.getSnapshot;
export const subscribeConnectPerformance = state.subscribe;

/** Everything above Low sends on the leading edge. */
export function connectLeadingEdge(): boolean {
  return state.getSnapshot().level !== 'Low';
}

export function patchConnectPerformance(patch: Partial<ConnectPerformanceState>): void {
  const s = state.getSnapshot();
  if (Object.entries(patch).some(([k, v]) => s[k as keyof ConnectPerformanceState] !== v)) state.set(patch);
}

/** /health answer; a fresh connect is a new revision baseline. */
export function applyConnectPerformanceFromHealth(raw: unknown): void {
  patchConnectPerformance({ ...normalizeConnectPerformance(raw), settingsRevision: -1 });
}

/** settings_changed push; true when applied (malformed or not newer is dropped). */
export function applyConnectSettingsPush(msg: { settingsRevision?: unknown; performance?: unknown }): boolean {
  const r = msg.settingsRevision;
  if (typeof r !== 'number' || !Number.isFinite(r) || typeof msg.performance !== 'string' || r <= state.getSnapshot().settingsRevision) return false;
  patchConnectPerformance({ ...normalizeConnectPerformance(msg.performance), settingsRevision: r });
  return true;
}

export function resetConnectPerformance(): void {
  patchConnectPerformance(INITIAL);
}
