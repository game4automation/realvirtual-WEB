// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * welcome-modal-store — Pub/sub tracker for WelcomeModal visibility.
 *
 * KioskPlugin subscribes to this store to pause its idle detector while the
 * WelcomeModal is open (prevents auto-kiosk-start while the user sees the
 * blocking welcome dialog). WelcomeModal calls setWelcomeModalOpen() from a
 * useEffect so open/close transitions are captured reliably.
 *
 * Pattern matches `pdf-viewer-store.tsx` / `message-panel-store.ts` /
 * `instruction-store.ts` (module-level state + useSyncExternalStore).
 */

import { useSyncExternalStore } from 'react';
import { createStore } from './create-store';
import { setStartupModalOpen } from './startup-modal-coordinator';
import { modeContext } from '../rv-mode-manager';
import { ensureUIElementRule, getActiveContexts, isUIElementVisible, useUIVisible, type UIVisibilityRule } from './ui-context-store';
import { readLocalStorage } from './rv-storage-keys';
import { hadDeepLinkAtEntry } from '../rv-entry-intent';
import { isWelcomeAutoOpenSuppressed } from '../recording-mode';
import { getConnectAgentApproval, useConnectAgentApproval } from './ai-consent-store';
import { appProfileVersion, appStartWindow, setStartWindowOpener, subscribeAppProfile } from '../rv-app-profile';
import { writeLocalStorage } from '../rv-safe-storage';

const _store = createStore<boolean>(false);
let welcomeShown = false;
// ActivityBar swaps LogoBadge instances on layout changes. Keep the request
// until an accepted close, even when no host is mounted or the chunk is loading.
const manualOpen = createStore<boolean>(false);

/**
 * The side-bar Start entry belongs to the public demo build only (same build flag as the
 * demo welcome); every other build keeps the logo as the way to the chooser.
 */
let startEntryEnabled = false; // Thomas 09.12.2026: no Start (home) entry in the side bar, also not in the public demo; the logo opens the chooser.
export function isStartEntryEnabled(): boolean { return startEntryEnabled; }
/** Tests only: the build flag is false under vitest. */
export function setStartEntryEnabledForTests(enabled: boolean): void { startEntryEnabled = enabled; }

/**
 * Manual Start entry uses the same chooser host as the logo. An application profile with a start window
 * (plan-2852 D19) sends the logo and every other request there instead: the project entry's own
 * window opens through `ui.panel.open`, the Welcome window stays closed.
 */
export function requestWelcomeModal(): void {
  const start = appStartWindow();
  if (start) {
    void import('./register-window').then(m => m.requestWindow('open', start));
    return;
  }
  if (!manualOpen.getSnapshot()) manualOpen.set(() => true);
}
export function subscribeWelcomeModalRequests(open: () => void): () => void {
  return manualOpen.subscribe(() => { if (manualOpen.getSnapshot()) open(); });
}
export function useWelcomeModalRequested(): boolean {
  return useSyncExternalStore(manualOpen.subscribe, manualOpen.getSnapshot, manualOpen.getSnapshot);
}
export function clearWelcomeModalRequest(): void {
  if (manualOpen.getSnapshot()) manualOpen.set(() => false);
}

/**
 * Ask the open Welcome window to close — the second press of its toggle (the
 * Start entry, ui-surfaces W2, plan-2578). The modal itself decides: in the
 * forced terms state (W4) it refuses and stays open.
 */
const closeRequests = new Set<() => void>();
export function requestWelcomeModalClose(): void {
  for (const close of closeRequests) close();
}
export function subscribeWelcomeModalCloseRequests(close: () => void): () => void {
  closeRequests.add(close);
  return () => { closeRequests.delete(close); };
}

// ─── Auto-open gate (plan-387) ──────────────────────────────────────────

/**
 * Visibility id for the AUTOMATIC first-visit opening of the welcome dialog.
 * Stable so a deployment can override the rule via `ui.visibilityOverrides`.
 */
export const WELCOME_AUTO_OPEN_UI_ELEMENT_ID = 'welcome-auto-open';

/**
 * Where the welcome dialog is NOT allowed to open itself.
 *
 * The dialog is a product pitch that offers an "HMI Demo" and a "Planner Demo"
 * — the latter an authoring entry point. A stranger following a shared Viewer
 * link must land on the running machine, not on that (plan-387 F4). Only the
 * automatic opening is gated: the logo/About click path stays intact in every
 * workspace, which is why this is a rule on its own id and not a gate on the
 * LogoBadge element.
 *
 * Hosted customer links land directly in the start document (project.json
 * settings.start), without the welcome pitch or click consent (Thomas decision,
 * 2026-11-18: the customer license applies). Deployments can override this via
 * `ui.visibilityOverrides['welcome-auto-open']`.
 *
 * `hiddenIn` fails OPEN, deliberately: the CONNECT embed path skips mode boot
 * entirely, so no `mode:*` context is ever active there and its pre-387
 * behaviour is preserved.
 */
export const WELCOME_AUTO_OPEN_VISIBILITY_RULE: UIVisibilityRule = {
  hiddenIn: [modeContext('viewer'), 'hosted'],
};

/**
 * One decision for the welcome host and the fallback terms notice (plan-2666).
 * Predicts the automatic opening even before the scene is ready; readiness and
 * the blocking usage gate only delay it. Hosts keep manual openings separate.
 */
export function welcomeWillShow(pending = true): boolean {
  // A start window of the application replaces the Welcome window, also its automatic opening.
  return appStartWindow() === null && welcomeAutoOpenAllowed(pending);
}

/**
 * The conditions of the automatic first-visit opening, without the application's start window: the same
 * answer decides whether the Welcome window or the application's start window opens by itself.
 */
export function welcomeAutoOpenAllowed(pending = true): boolean {
  ensureUIElementRule(WELCOME_AUTO_OPEN_UI_ELEMENT_ID, WELCOME_AUTO_OPEN_VISIBILITY_RULE);
  const search = globalThis.location?.search ?? '';
  return pending
    && !readLocalStorage('rv-welcome-dismissed')
    && new URLSearchParams(search).get('welcome') !== '0'
    && !isWelcomeAutoOpenSuppressed(search)
    && !hadDeepLinkAtEntry()
    && isUIElementVisible(WELCOME_AUTO_OPEN_UI_ELEMENT_ID, getActiveContexts())
    && !getConnectAgentApproval()?.licenseAccepted;
}

/** Re-evaluate the same predicate when visibility overrides or CONNECT change. */
export function useWelcomeWillShow(pending = true): boolean {
  useSyncExternalStore(subscribeAppProfile, appProfileVersion, appProfileVersion);
  useUIVisible(WELCOME_AUTO_OPEN_UI_ELEMENT_ID, WELCOME_AUTO_OPEN_VISIBILITY_RULE);
  useConnectAgentApproval();
  return welcomeWillShow(pending);
}

/**
 * The automatic first-visit opening of an application's start window (plan-2852 D19): under the conditions of
 * the Welcome window it replaces, once per browser (the Welcome window's dismissed flag is set when it opens).
 */
setStartWindowOpener(async (panelId, viewer) => {
  if (!welcomeAutoOpenAllowed()) return;
  writeLocalStorage('rv-welcome-dismissed', '1');
  const { requestWindow } = await import('./register-window');
  await requestWindow('open', panelId, undefined, viewer);
});

/** Once the welcome carried the terms, closing it must not produce another notice. */
export function hasWelcomeModalShown(): boolean { return welcomeShown; }

/** Set the modal open state. Called by WelcomeModal.tsx in a useEffect. */
export function setWelcomeModalOpen(open: boolean): void {
  if (open) welcomeShown = true;
  if (_store.getSnapshot() === open) return;
  _store.set(() => open);
  setStartupModalOpen('welcome', open);
}

/** Subscribe to visibility changes. Returns unsubscribe function. */
export function subscribeWelcomeModal(listener: () => void): () => void {
  return _store.subscribe(listener);
}

/** Current visibility state (synchronous snapshot). */
export function isWelcomeModalOpen(): boolean {
  return _store.getSnapshot();
}

/** React hook — returns live visibility state. */
export function useWelcomeModalOpen(): boolean {
  return useSyncExternalStore(subscribeWelcomeModal, isWelcomeModalOpen, isWelcomeModalOpen);
}

/**
 * The forced terms state (W4) of the visible Welcome window, published by
 * WelcomeModal so the `welcome` window opener can refuse `ui.panel.close` with
 * its reason (W11, plan-2578 P4). Only meaningful while the window is open.
 */
let mustAcceptTerms = false;
export const WELCOME_TERMS_REFUSAL = 'Accept the terms first: the Welcome window asks for an answer';
export function setWelcomeMustAccept(mustAccept: boolean): void { mustAcceptTerms = mustAccept; }
export function isWelcomeMustAccept(): boolean { return mustAcceptTerms && isWelcomeModalOpen(); }

/** @internal — test-only reset. */
export function _resetWelcomeModalForTests(): void {
  if (import.meta.env.PROD) {
    throw new Error('_resetWelcomeModalForTests() must not be called in production');
  }
  _store.set(() => false);
  clearWelcomeModalRequest();
  welcomeShown = false;
  mustAcceptTerms = false;
  setStartupModalOpen('welcome', false);
}
