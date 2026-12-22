// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../../rv-safe-storage';
import { useEffect } from 'react';
import { holdConnectConfigEditing } from '../connect-state';
import { type SignalFilterState, type PlcTypeKind, emptySignalFilterState } from '../signal-list-filter';


// ── Shared destructive-action confirmation ────────────────────────────────
// Lives in ConfirmActionDialog.tsx (shared with ConnectOptionsWindow).

// ── View-state persistence (survives browser reload) ──────────────────────
// Which interface is expanded, plus the per-interface signal filter and the
// collapsed topic groups. Keyed per interface where relevant.
const LS_CONNECT_EXPANDED = 'rv-connect-expanded-iface';
const LS_CONNECT_FILTER = 'rv-connect-filter';        // + ':' + iface.id
const LS_CONNECT_COLLAPSED = 'rv-connect-collapsed';  // + ':' + iface.id
const LS_CONNECT_SCROLL = 'rv-connect-scroll';        // + ':' + iface.id

export function loadExpandedIface(): string | null {
  return readLocalStorage(LS_CONNECT_EXPANDED) || null;
}
export function saveExpandedIface(id: string | null): void {
  try {
    if (id) writeLocalStorage(LS_CONNECT_EXPANDED, id);
    else removeLocalStorage(LS_CONNECT_EXPANDED);
  } catch { /* storage unavailable */ }
}
export function loadSignalFilter(ifaceId: string): SignalFilterState {
  const base = emptySignalFilterState();
  try {
    const raw = readLocalStorage(`${LS_CONNECT_FILTER}:${ifaceId}`);
    if (!raw) return base;
    const p = JSON.parse(raw) as Partial<SignalFilterState> & { types?: string[] };
    if (typeof p.text === 'string') base.text = p.text;
    if (p.active) base.active = p.active;
    if (p.connected) base.connected = p.connected;
    if (p.binding) base.binding = p.binding;
    if (p.recorded) base.recorded = p.recorded;
    if (Array.isArray(p.types)) for (const t of p.types) base.types.add(t as PlcTypeKind);
    return base;
  } catch { return base; }
}
export function saveSignalFilter(ifaceId: string, f: SignalFilterState): void {
  try { writeLocalStorage(`${LS_CONNECT_FILTER}:${ifaceId}`, JSON.stringify({ ...f, types: [...f.types] })); } catch { /* storage unavailable */ }
}
/**
 * Collapse identities are TYPED (plan-352 §2.4): `topic:<name>` for a configured topic group,
 * `tree:<path>` for a derived MQTT topic-tree node. Without the prefix a topic literally named
 * `rv` and the tree node `rv` would share one collapse state.
 *
 * The PERSISTED form stays the legacy one — a bare topic name — so existing localStorage entries
 * keep working unchanged; only tree keys are written with their prefix. A stored key that is not a
 * tree key therefore always reads back as a topic key and can never collapse a tree node by
 * accident.
 */
const TREE_KEY_PREFIX = 'tree:';
export const topicKey = (topic: string): string => `topic:${topic}`;
export const treeKey = (path: string): string => `${TREE_KEY_PREFIX}${path}`;

export function loadCollapsedGroups(ifaceId: string): Set<string> {
  try {
    const raw = readLocalStorage(`${LS_CONNECT_COLLAPSED}:${ifaceId}`);
    const stored = raw ? JSON.parse(raw) as string[] : [];
    return new Set(stored.map(key => key.startsWith(TREE_KEY_PREFIX) ? key : topicKey(key)));
  } catch { return new Set(); }
}
export function saveCollapsedGroups(ifaceId: string, s: Set<string>): void {
  const stored = [...s].map(key => key.startsWith(TREE_KEY_PREFIX) ? key : key.replace(/^topic:/, ''));
  try { writeLocalStorage(`${LS_CONNECT_COLLAPSED}:${ifaceId}`, JSON.stringify(stored)); } catch { /* storage unavailable */ }
}
// Scroll offset of the virtualized signal list, one value per interface
// (plan-344 Phase 3.4). Closing the panel returns `null` from ConnectPanel, which
// unmounts SignalListView together with its scroll container — filter and
// collapsed groups survive because they are persisted, the scroll position did
// not. Deliberately NOT a general scroll-restore mechanism: one number per
// interface, written on scroll and restored on mount.
export function loadSignalScroll(ifaceId: string): number {
  try {
    const raw = readLocalStorage(`${LS_CONNECT_SCROLL}:${ifaceId}`);
    const n = raw === null ? 0 : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
export function saveSignalScroll(ifaceId: string, offset: number): void {
  try {
    if (offset > 0) writeLocalStorage(`${LS_CONNECT_SCROLL}:${ifaceId}`, String(Math.round(offset)));
    else removeLocalStorage(`${LS_CONNECT_SCROLL}:${ifaceId}`);
  } catch { /* storage unavailable */ }
}

/**
 * plan-2024 F3: while an edit surface is open, a config push must not replace what the user is
 * working on - connect-store holds the pushed config and the panel offers a Reload instead.
 */
export function useConfigEditHold(active: boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    return holdConnectConfigEditing();
  }, [active]);
}

export function loadConnectFocus(): boolean { return readLocalStorage('rv-connect-focus') === 'true'; }
export function saveConnectFocus(value: boolean): void { writeLocalStorage('rv-connect-focus', String(value)); }
export function loadConnectCompact(): 'auto' | 'on' | 'off' {
  const value = readLocalStorage('rv-connect-compact');
  return value === 'on' || value === 'off' ? value : 'auto';
}
export function saveConnectCompact(value: 'auto' | 'on' | 'off'): void { writeLocalStorage('rv-connect-compact', value); }
