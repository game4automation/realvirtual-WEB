// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Open state of the CONNECT Settings window (`connect-options`, plan-2578 P4).
 *
 * It used to be React state of the CONNECT panel, so its `ui.panel.*` opener
 * could only exist while the panel was mounted (Codex P4-6). Here it outlives
 * the panel: the connect plugin's opener writes it, the panel renders it.
 *
 * A trigger knows more than `ui.panel.open {panelId}` carries — the section to
 * show, the element to give the focus back to, an activation request. It notes
 * that as the open INTENT right before it dispatches; the opener takes the
 * intent when the command arrives (once), a close drops it.
 *
 * Location: the startup opener reads it, so it is a leaf beside
 * `connect-state.ts`, not part of the lazily loaded panel body in `connect/`.
 */

import type { ConnectOptionsSection } from './ConnectOptionsWindow';
import { createStore } from './create-store';

export interface ConnectOptionsWindowState {
  open: boolean;
  section: ConnectOptionsSection;
  /** Bumped on every open: the window re-scrolls to `section` and re-focuses. */
  request: number;
  /** Where the focus returns on close. */
  trigger: HTMLElement | null;
  activate?: boolean;
}

export interface ConnectOptionsIntent {
  section?: ConnectOptionsSection;
  trigger?: HTMLElement | null;
  activate?: boolean;
}

const INITIAL: ConnectOptionsWindowState = { open: false, section: 'connection', request: 0, trigger: null };
// The shared store factory (plan-2578 fix 5): no second pub/sub of its own.
const store = createStore<ConnectOptionsWindowState>(INITIAL);
let intent: ConnectOptionsIntent | null = null;

export const subscribeConnectOptionsWindow = store.subscribe;
export const getConnectOptionsWindow = store.getSnapshot;

/** Open (or re-target) the window. Implementations only: the opener and the `connect.openPanel` continuation. */
export function openConnectOptionsWindow(section: ConnectOptionsSection = 'connection', trigger: HTMLElement | null = null, activate = false): void {
  store.set(prev => ({ open: true, section, request: prev.request + 1, trigger, activate }));
}

/** Close the window. Implementations only (the opener, the panel's register-section continuation). */
export function closeConnectOptionsWindow(): void {
  intent = null;
  if (store.getSnapshot().open) store.set({ open: false });
}

/** A trigger's extra data for the `ui.panel.open/toggle` it is about to dispatch. */
export function noteConnectOptionsIntent(next: ConnectOptionsIntent): void { intent = next; }
/** The noted intent, once. */
export function takeConnectOptionsIntent(): ConnectOptionsIntent | null {
  const taken = intent;
  intent = null;
  return taken;
}

/** Test seam. */
export function resetConnectOptionsWindowForTests(): void {
  intent = null;
  store.set(() => INITIAL);
}
