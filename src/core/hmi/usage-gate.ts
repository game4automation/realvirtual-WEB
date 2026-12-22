// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2299: enforcement only; terms-gate owns the consent decision.
import type { TermsGateMode } from './terms-consent-store';
import type { requireTermsConsent as RequireTermsConsent } from './terms-gate';
import type { showDeferredTermsNotice as ShowDeferredTermsNotice } from './deferred-terms-notice';
export const TERMS_REFUSAL = 'Terms of use not accepted.';
let gateMode: TermsGateMode = __RV_TERMS_GATE__;
let deferredTerms = false;
let interactionLocked = false;
let interactionReleased = Promise.resolve();
let resolveInteraction: (() => void) | undefined;
let actionDecision: Promise<boolean> | undefined;
let removeDeferredNotice: (() => void) | undefined;
/**
 * The terms dialog and the deferred notice are React UI, and the consent record is an HMI store.
 * This module stays import-free of all three
 * (it is the first import of main.ts and part of the community embed graph, whose HMI ratchet
 * may only shrink: tests/embed-lazy-core-imports.node.test.ts). The viewer boot injects both
 * loaders and the consent check; without them (embed, tests) no consent is assumed, so a needed
 * terms decision fails closed.
 */
export interface TermsUiLoaders {
  hasConsent: (mode: Exclude<TermsGateMode, 'off'>) => boolean;
  gate: () => Promise<{ requireTermsConsent: typeof RequireTermsConsent }>;
  notice: () => Promise<{ showDeferredTermsNotice: typeof ShowDeferredTermsNotice }>;
}
let termsUi: TermsUiLoaders | undefined;
export function installTermsUi(loaders: TermsUiLoaders): void { termsUi = loaders; }
function hasTermsConsent(mode: Exclude<TermsGateMode, 'off'>): boolean { return termsUi?.hasConsent(mode) ?? false; }
function loadTermsUi<K extends 'gate' | 'notice'>(kind: K): ReturnType<TermsUiLoaders[K]> {
  if (!termsUi) return Promise.reject(new Error('terms UI not installed')) as ReturnType<TermsUiLoaders[K]>;
  return termsUi[kind]() as ReturnType<TermsUiLoaders[K]>;
}
export const USAGE_GATE_ROOT_ATTR = 'data-rv-usage-gate';
type State = 'idle' | 'pending' | 'granted';
type UsageViewer = { setSimulationPaused(reason: string, paused: boolean): void };
/** Attested service run only; never persisted. */
export const viewerService = { sessionId: '', trustProjectCode: false, attempted: false, project: '' };
let state: State = 'idle';
let viewer: UsageViewer | undefined;
let resolveGranted: (() => void) | undefined;
let granted = Promise.resolve();
let observer: MutationObserver | undefined;
const madeInert = new Set<Element>();
const listeners = new Set<() => void>();
let pressed: { key: string; root: Element; target: HTMLElement } | undefined;
const selector = `[${USAGE_GATE_ROOT_ATTR}]`;
const keyboard = ['keydown', 'keyup', 'keypress'];
const events = [...keyboard, 'pointerdown', 'pointerup', 'pointermove', 'pointercancel',
  'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'auxclick', 'wheel',
  'touchstart', 'touchmove', 'touchend', 'touchcancel', 'contextmenu', 'dragstart',
  'dragenter', 'dragleave', 'dragover', 'dragend', 'drop', 'paste', 'copy', 'cut', 'change', 'input'];

export function isInteractionLocked(): boolean { return interactionLocked; }
export function whenInteractionReleased(): Promise<void> { return interactionReleased; }
/** The chooser is informational throughout a deferred demo visit, including after acceptance. */
export function isTermsDeferred(): boolean { return deferredTerms; }
export function needsTermsForAction(): boolean {
  return gateMode !== 'off' && !viewerService.sessionId &&
    !(typeof navigator !== 'undefined' && navigator.webdriver === true) && !hasTermsConsent(gateMode);
}

/** Called only once settings.json has settled; missing/failed config is classic. */
export async function configureUsageGate(termsOnFirstAction?: boolean, mode: TermsGateMode = __RV_TERMS_GATE__): Promise<void> {
  gateMode = mode;
  deferredTerms = mode === 'demo' && termsOnFirstAction === true;
  if (!needsTermsForAction()) { settleUsageGate(); return; }
  if (mode === 'demo' && termsOnFirstAction === true) {
    releaseInteraction();
    const termsForBoot = granted;
    void loadTermsUi('notice').then(({ showDeferredTermsNotice }) => {
      if (isUsageLocked() && granted === termsForBoot) removeDeferredNotice = showDeferredTermsNotice();
    }).catch(error => console.error('[usage-gate] Could not load terms notice', error));
    return;
  }
  const { requireTermsConsent } = await loadTermsUi('gate');
  await requireTermsConsent({ mode });
  settleUsageGate();
}

/** Shared across all origins and triggers; a refusal grants nothing. */
export function requireTermsForAction(action: string): Promise<boolean> {
  if (!needsTermsForAction()) { settleUsageGate(); return Promise.resolve(true); }
  if (actionDecision) return actionDecision;
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  lockInteraction();
  actionDecision = loadTermsUi('gate')
    .then(m => m.requireTermsConsent({ mode: gateMode, dismissible: true, action }))
    .then(accepted => {
      if (accepted) settleUsageGate();
      return accepted;
    })
    .catch(error => { console.error('[usage-gate] Could not load terms', error); return false; })
    .finally(() => {
      actionDecision = undefined;
      releaseInteraction();
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    });
  return actionDecision;
}

export function isUsageLocked(): boolean { return state === 'pending'; }
export function subscribeUsageGate(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
export function whenUsageGranted(): Promise<void> { return granted; }
export function onUsageGranted(cb: () => void): () => void {
  let active = true;
  void whenUsageGranted().then(() => { if (active) cb(); });
  return () => { active = false; };
}
function notify(): void { for (const cb of listeners) cb(); }
function topRoot(): Element | undefined {
  return Array.from(document.querySelectorAll(selector)).at(-1);
}
function intercept(event: Event): void {
  if (!isInteractionLocked()) return;
  const root = topRoot();
  if (!keyboard.includes(event.type)) {
    if (event.composedPath().some(node => node instanceof Element && node.matches(selector))) return;
  }
  event.stopImmediatePropagation();
  event.preventDefault();
  if (!(event instanceof KeyboardEvent) || !root) return;
  const key = event.key === 'Spacebar' ? ' ' : event.key;
  if (event.type === 'keydown' && key === 'Tab') {
    pressed = undefined;
    const controls = Array.from(root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter(el => !el.closest('[inert]') && el.getClientRects().length > 0);
    const index = controls.indexOf(document.activeElement as HTMLElement);
    const next = index < 0 ? (event.shiftKey ? controls.length - 1 : 0)
      : (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
    controls[next]?.focus();
    return;
  }
  if (event.type === 'keydown' && key === 'Escape') {
    root.dispatchEvent(new CustomEvent('rv-terms-dismiss'));
    return;
  }
  if (key !== 'Enter' && key !== ' ') return;
  if (event.type === 'keydown') {
    if (event.repeat || pressed) return;
    const target = document.activeElement;
    if (target instanceof HTMLElement && root.contains(target) && target.matches('button:not([disabled]), a[href]')) {
      pressed = { key, root, target };
    }
  } else if (event.type === 'keyup') {
    const activation = pressed;
    pressed = undefined;
    if (activation?.key === key && activation.root === root &&
      activation.target === document.activeElement && root.contains(activation.target)) activation.target.click();
  }
}
function updateInert(): void {
  for (const child of Array.from(document.body.children)) {
    const gate = child.matches(selector);
    if (gate && madeInert.delete(child)) child.removeAttribute('inert');
    if (!gate && !child.hasAttribute('inert')) {
      child.setAttribute('inert', '');
      madeInert.add(child);
    }
  }
}
function install(): void {
  for (const event of events) window.addEventListener(event, intercept, { capture: true, passive: false });
}
// This import must precede every module that installs capture listeners.
if (typeof window !== 'undefined') {
  install();
  Object.defineProperty(window, '__rvUsageGate', {
    configurable: true, value: Object.freeze({ get state() { return state; } }), writable: false,
  });
}
export function reserveUsageGate(): void {
  if (viewerService.sessionId) return;
  if (typeof navigator !== 'undefined' && navigator.webdriver === true) return;
  if (isUsageLocked()) return;
  state = 'pending';
  granted = new Promise<void>(resolve => { resolveGranted = resolve; });
  lockInteraction();
}
function lockInteraction(): void {
  if (interactionLocked) return;
  interactionLocked = true;
  interactionReleased = new Promise<void>(resolve => { resolveInteraction = resolve; });
  pressed = undefined;
  install();
  updateInert();
  observer = new MutationObserver(updateInert);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: [USAGE_GATE_ROOT_ATTR] });
  viewer?.setSimulationPaused('usage-gate', true);
  notify();
}
/** Release local interaction without ever granting terms. */
export function releaseInteraction(): void {
  if (!interactionLocked) return;
  interactionLocked = false;
  pressed = undefined;
  observer?.disconnect();
  observer = undefined;
  for (const child of madeInert) child.removeAttribute('inert');
  madeInert.clear();
  for (const event of events) window.removeEventListener(event, intercept, true);
  viewer?.setSimulationPaused('usage-gate', false);
  resolveInteraction?.();
  resolveInteraction = undefined;
  notify();
}
export function settleUsageGate(): void {
  if (!isUsageLocked()) return;
  state = 'granted';
  removeDeferredNotice?.();
  removeDeferredNotice = undefined;
  releaseInteraction();
  resolveGranted?.();
  resolveGranted = undefined;
  notify();
}
export function attachUsageViewer(next: UsageViewer): void {
  viewer = next;
  if (isInteractionLocked()) viewer.setSimulationPaused('usage-gate', true);
}
/** Failed imports/decisions never unlock the application (plan-2299). */
export function showUsageGateError(): void {
  const root = document.createElement('div');
  root.setAttribute(USAGE_GATE_ROOT_ATTR, '');
  root.style.cssText = 'position:fixed;inset:0;z-index:30001;background:rgba(0,0,0,.55);color:white;display:grid;place-content:center;gap:16px';
  const message = document.createElement('p');
  message.textContent = 'Could not load the consent dialog. Please reload.';
  const retry = document.createElement('button');
  retry.textContent = 'Reload';
  retry.onclick = () => window.location.reload();
  root.append(message, retry);
  document.body.append(root);
  retry.focus();
}
