// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-seat-holder-tab.ts — plan-2400 Phase 3: the other tab CONNECT says holds the write seat
 * (`seatHolder: { tab, document }` in the `status` frame of the CONNECT channel). The write-seat status line names it
 * ("Live commissioning runs in tab t-4k7q2m (Cell A)") instead of an anonymous session id.
 *
 * Display only. CONNECT builds it from what the holding tab itself reports; the seat decision stays in CONNECT's
 * seat registry and this value never feeds a write.
 *
 * A leaf module on purpose: the lazy banner reads it without importing the bridge plugin (plan-713 NF3).
 */

import { createStore } from '../../core/hmi/create-store';

export interface SeatHolderTab { tab: string; document: string | null }

const store = createStore<{ holder: SeatHolderTab | null }>({ holder: null });

/** Set by the MCP bridge from each `status` frame; null when CONNECT names none or the channel closed. */
export function setSeatHolderTab(value: unknown): void {
  const next = parseSeatHolderTab(value);
  const current = store.getSnapshot().holder;
  if (current?.tab === next?.tab && current?.document === next?.document) return;
  store.set({ holder: next });
}

export function parseSeatHolderTab(value: unknown): SeatHolderTab | null {
  if (!value || typeof value !== 'object') return null;
  const { tab, document } = value as { tab?: unknown; document?: unknown };
  if (typeof tab !== 'string' || !tab) return null;
  return { tab: tab.slice(0, 64), document: typeof document === 'string' && document ? document.slice(0, 120) : null };
}

export const getSeatHolderTab = (): SeatHolderTab | null => store.getSnapshot().holder;
export const subscribeSeatHolderTab = store.subscribe;
