// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, readSessionStorage, removeLocalStorage, removeSessionStorage, writeLocalStorage, writeSessionStorage } from './rv-safe-storage';

/**
 * Analytics consent (GDPR / §25 TDDDG).
 *
 * Google Analytics is a non-essential tracker: it sets cookies and transfers
 * personal data, so it must NOT load until the user has actively opted in.
 * The bar remembers either explicit answer in localStorage. Only 'granted'
 * enables analytics. Resetting either answer brings the bar back on reload.
 *
 * When no analytics id is configured (e.g. private/self-hosted deploys),
 * isAnalyticsConfigured() is false and the whole consent flow is skipped —
 * the app boots normally with no banner and no gate.
 *
 * A SESSION DECLINE (plan-564 F6/F14) is separate from the saved answer: the link
 * parameter `?consent=decline` answers the dialog with "no" for this browser
 * session — the app starts, analytics never loads. It is kept apart from the
 * opt-in on purpose: it can never be read as consent, it is not persisted
 * beyond the session (sessionStorage), and declining unlocks nothing that the
 * Decline button does not — which is why any link may carry it.
 */

import { useSyncExternalStore } from 'react';
import { getAppConfig } from './rv-app-config';

const STORAGE_KEY = 'rv-analytics-consent';
/** sessionStorage key of the per-session decline (plan-564). */
export const SESSION_DECLINE_KEY = 'rv-analytics-declined-session';

const listeners = new Set<() => void>();
export type AnalyticsConsentState = 'granted' | 'declined' | 'undecided';
let consent = readInitial();
/** In-memory mirror of the session decline (sessionStorage may be disabled). */
let sessionDeclined = false;

function readInitial(): AnalyticsConsentState {
  const saved = readLocalStorage(STORAGE_KEY);
  return saved === 'granted' || saved === 'declined' ? saved : 'undecided';
}

export function getAnalyticsConsentState(): AnalyticsConsentState {
  return consent;
}

function emit(): void {
  for (const l of listeners) l();
}

/** True when a tracker is configured in settings.json (analytics.googleAnalyticsId). */
export function isAnalyticsConfigured(): boolean {
  return !!getAppConfig().analytics?.googleAnalyticsId;
}

/** True once the user has explicitly opted in to analytics. */
export function hasAnalyticsConsent(): boolean {
  return consent === 'granted';
}

function recordAnswer(answer: 'granted' | 'declined'): void {
  if (consent === answer) return;
  consent = answer;
  writeLocalStorage(STORAGE_KEY, answer);
  emit();
}

export function grantAnalyticsConsent(): void {
  recordAnswer('granted');
}

/** Only the Decline button records a lasting refusal. */
export function declineAnalyticsConsent(): void {
  recordAnswer('declined');
}

/** Clear both the saved answer and any link directive from this session. */
export function resetAnalyticsConsent(): void {
  consent = 'undecided';
  removeLocalStorage(STORAGE_KEY);
  resetAnalyticsSessionDecline();
}

/**
 * The consent directive a link carries: `?consent=decline` → 'decline'.
 * Nothing else is recognised — in particular there is no URL way to GRANT.
 */
export function readConsentUrlDirective(search: string): 'decline' | null {
  try {
    return new URLSearchParams(search).get('consent') === 'decline' ? 'decline' : null;
  } catch {
    return null;
  }
}

/** Record a decline for this browser session (never persisted beyond it). */
export function declineAnalyticsForSession(): void {
  writeSessionStorage(SESSION_DECLINE_KEY, '1');
  sessionDeclined = true;
  emit();
}

/** Forget the session decline — the dialog is asked again on the next boot. */
export function resetAnalyticsSessionDecline(): void {
  sessionDeclined = false;
  removeSessionStorage(SESSION_DECLINE_KEY);
  emit();
}

/** True when this session declined analytics — a state distinct from consent. */
export function hasAnalyticsSessionDecline(): boolean {
  if (sessionDeclined) return true;
  try { return readSessionStorage(SESSION_DECLINE_KEY) === '1'; } catch { return false; }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** React hook — re-renders when consent changes. */
export function useAnalyticsConsent(): boolean {
  return useAnalyticsConsentState() === 'granted';
}

export function useAnalyticsConsentState(): AnalyticsConsentState {
  return useSyncExternalStore(subscribe, getAnalyticsConsentState, getAnalyticsConsentState);
}

/**
 * True while the analytics question is on screen (LOP #971). The bar paints
 * below the HMI shell on purpose, so a first-run hint inside the shell would
 * cover it on a phone; such hints wait until the question is answered.
 */
let questionOpen = false;
export function isAnalyticsQuestionOpen(): boolean {
  return questionOpen;
}
export function setAnalyticsQuestionOpen(open: boolean): void {
  if (questionOpen === open) return;
  questionOpen = open;
  emit();
}
export function useAnalyticsQuestionOpen(): boolean {
  return useSyncExternalStore(subscribe, isAnalyticsQuestionOpen, isAnalyticsQuestionOpen);
}
