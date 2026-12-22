// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandContext } from './rv-command-registry';

// ui.panel.list/open/close/toggle: mounted windows and openers (a returned string refuses).
export interface PanelOpener {
  title: string;
  /** Stored component type of the target reference, e.g. `realvirtual.PLCProgram`. */
  targetComponentType?: string;
  currentPanelId?(target?: string): string | undefined;
  currentTarget?(): string | undefined;
  instances?(): { target?: string; panelId: string; open?: boolean }[];
  setOpen(open: boolean, target: string | undefined, ctx: CommandContext): string | void | Promise<string | void>;
  // ── plan-2578 P4 (ui-surfaces W2/W3/W11): all optional, every older opener stays valid ──
  /** Window class: docked `LeftPanel`, tool or context `FloatingPanel`, full-screen overlay. */
  kind?: 'docked' | 'tool' | 'context' | 'overlay';
  /** true: a second target opens a second instance (Parametric); false/absent: one instance, retargeted. */
  multiInstance?: boolean;
  /**
   * Whether the window is open — with `target`, the instance for exactly that
   * target. `ui.panel.toggle` closes what this answers true for; `ui.panel.list`
   * reports it for windows that are not a mounted `FloatingPanel`.
   */
  isOpen?(target?: string): boolean;
  /** Re-render hook for toggles that show the open state (`useWindowToggle`). */
  subscribe?(fn: () => void): () => void;
  /**
   * A surface that may not close (ControlWindow, a forced Welcome): `ui.panel.close`
   * and the closing half of `ui.panel.toggle` answer with this reason and change
   * nothing (W11).
   */
  closeRefusal?(target?: string): string | undefined;
  /**
   * W5 (ControlWindow / operator panel only, Thomas 2026-12-01): the closing half
   * of `ui.panel.toggle` collapses or expands the window instead of closing it.
   * Without this capability a toggle of a window that refuses to close returns
   * the refusal and changes nothing.
   */
  collapseInsteadOfClose?: boolean;
  /**
   * A context window that only exists for a target (Sensor history): the refusal
   * of an open or toggle WITHOUT one — checked before the toggle is derived, so
   * an addressless trigger never closes another target's window (Codex N1).
   */
  targetRequired?: string;
}
/**
 * The answer to `ui.panel.close` on an operator panel — every window with
 * `collapseInsteadOfClose`, the planning window included (W5/W11, binding
 * decision, Thomas 2026-12-01). One constant so the words never drift.
 */
export const OPERATOR_PANEL_CLOSE_REFUSAL = 'Operator panels collapse instead of closing';
export interface MountedPanel {
  title: string;
  open: boolean;
  /** Close of a mounted window WITHOUT an opener (legacy, W11 inventory). */
  close?: () => void;
  /**
   * A mounted view of a registered window (`registeredWindow`): `ui.panel.*` on
   * this mounted id is answered by that opener and target — never by a direct
   * close of the view; without the opener the window is unavailable (plan-2578 P4).
   */
  window?: { panelId: string; target?: string };
}
export const panelOpeners = new Map<string, PanelOpener>();
export const mountedPanels = new Map<string, MountedPanel>();

function put<T>(map: Map<string, T>, id: string, v: T): () => void {
  map.set(id, v);
  return () => { if (map.get(id) === v) map.delete(id); };
}
const openerListeners = new Set<() => void>();
let openerVersion = 0;
const notifyOpeners = () => { openerVersion++; for (const fn of openerListeners) fn(); };
export const getPanelOpenerVersion = () => openerVersion;
export function subscribePanelOpeners(fn: () => void): () => void {
  openerListeners.add(fn); return () => { openerListeners.delete(fn); };
}
export function registerPanelOpener(id: string, o: PanelOpener): () => void {
  const off = put(panelOpeners, id, o);
  notifyOpeners();
  return () => { if (panelOpeners.get(id) === o) { off(); notifyOpeners(); } };
}
/**
 * A mounted window under its fixed id (W11). A second simultaneous mount of the
 * same id would share geometry and `ui.panel.*` with the first: dev builds warn.
 */
export function notePanelMounted(id: string, m: MountedPanel): () => void {
  const prev = mountedPanels.get(id);
  if (prev && prev !== m && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
    console.warn(`[panel-registry] panelId "${id}" is mounted twice at the same time; give each window its own panelId (plan-2578 W11).`);
  }
  return put(mountedPanels, id, m);
}

export const listOpenerKinds = (): string[] => [...new Set(['problems', 'stats-hub', 'des-event-queue', ...panelOpeners.keys()])].sort();

/** Hosts register readiness before their lazy runtime registers its opener. */
const panelHostReadiness = new Map<string, () => Promise<void>>();
export const registerPanelHostReadiness = (kind: string, ready: () => Promise<void>): (() => void) =>
  put(panelHostReadiness, kind, ready);
export async function whenPanelHostReady(kind: string, timeoutMs = 5000): Promise<void> {
  const ready = panelHostReadiness.get(kind);
  if (!ready) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.resolve().then(ready), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Panel host readiness timed out')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
