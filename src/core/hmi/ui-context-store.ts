// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * UI Context Store — Data-driven visibility for HMI elements.
 *
 * Manages a set of active "contexts" (e.g. 'fpv', 'planner', 'maintenance', 'xr')
 * and a map of visibility rules per UI element. Components subscribe via
 * `useUIVisible()` (useSyncExternalStore) — zero overhead when contexts don't change.
 *
 * Composes with existing `hmiVisible` (H key) toggle via AND logic in App.tsx:
 *   {hmiVisible && showKpiBar && <KpiBar />}
 */

import { useSyncExternalStore } from 'react';
import type { UISlotEntry } from '../rv-ui-plugin';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { isUiHidden, subscribeAppProfile } from '../rv-app-profile';

// ─── Types ──────────────────────────────────────────────────────────────

/** Well-known context identifiers + extensible via any string. */
export type UIContext = 'fpv' | 'planner' | 'maintenance' | 'xr' | 'kiosk' | string;

/** Visibility rule for a named UI element. */
export interface UIVisibilityRule {
  /** Element is hidden when ANY of these contexts is active. */
  hiddenIn?: UIContext[];
  /** Element is visible ONLY when ALL of these contexts are active. */
  shownOnlyIn?: UIContext[];
  /** Element is visible ONLY when AT LEAST ONE of these contexts is active (OR
   *  semantics). Used for multi-mode plugins (e.g. `['mode:hmi','mode:des']`)
   *  where exactly one mode context is ever active. Combined with `shownOnlyIn`
   *  / `hiddenIn` via AND. */
  shownOnlyInAny?: UIContext[];
}

// ─── Module-Level Singleton State ───────────────────────────────────────

let _activeContexts = new Set<string>();
export interface MinimalShell {
  recording: boolean;
  home?: boolean;
  attrs: Record<string, string>;
  css: string;
  visible(entry: UISlotEntry, operator: boolean): boolean;
}

type ShellOwner = { readonly shell: MinimalShell | null };
const gameViews = new Set<ShellOwner>();

// All live owners share the page presentation. Read its gate on every snapshot.
export function documentShell() {
  return gameViews.values().next().value?.shell ?? null;
}

/** Reserved for live document owners, never supplied by boot configuration. */
export function setGameView(owner: ShellOwner, active: boolean): void {
  if (active) gameViews.add(owner);
  else gameViews.delete(owner);
  if (isContextActive('game-view') !== (gameViews.size > 0)) _notify();
}
let _registeredRules = new Map<string, UIVisibilityRule>();
const _listeners = new Set<() => void>();

/** Immutable snapshot for useSyncExternalStore — replaced on every change. */
let _snapshot: ReadonlySet<string> = new Set<string>();

/** Rule version counter — bumped on registerUIElement so components re-evaluate. */
let _ruleVersion = 0;

/** Combined version used as the useSyncExternalStore snapshot key. */
let _storeVersion = 0;

// ─── Internal: Notification ─────────────────────────────────────────────

function _notify(): void {
  if (gameViews.size) _activeContexts.add('game-view');
  else _activeContexts.delete('game-view');
  _snapshot = new Set(_activeContexts);
  _storeVersion++;
  for (const fn of _listeners) fn();
}

subscribeAppProfile(_notify);
// ─── Context Management ─────────────────────────────────────────────────

/** Add a context to the active set. No-op if already active. */
export function activateContext(ctx: UIContext): void {
  if (_activeContexts.has(ctx)) return;
  _activeContexts.add(ctx);
  _notify();
}

/** Remove a context from the active set. No-op if not active. */
export function deactivateContext(ctx: UIContext): void {
  if (!_activeContexts.has(ctx)) return;
  _activeContexts.delete(ctx);
  _notify();
}

/** Convenience: activate or deactivate a context. */
export function setContext(ctx: UIContext, active: boolean): void {
  if (active) activateContext(ctx);
  else deactivateContext(ctx);
}

/**
 * Contexts that say WHERE the app runs (`embedded` in a frame, `hosted` deploy).
 * Boot sets them once; they are not "dynamic", so {@link resetDynamicContexts}
 * keeps them across every model load.
 */
const _bootContexts = new Set<string>();

/** Activate or deactivate a context that must survive model loads (boot only). */
export function setBootContext(ctx: UIContext, active: boolean): void {
  if (active) _bootContexts.add(ctx);
  else _bootContexts.delete(ctx);
  setContext(ctx, active);
}

/** Check whether a context is currently active. */
export function isContextActive(ctx: UIContext): boolean {
  return _activeContexts.has(ctx);
}

/** Get an immutable snapshot of all active contexts. */
export function getActiveContexts(): ReadonlySet<string> {
  return _snapshot;
}

/**
 * Clear all contexts except the given initial ones and the boot contexts.
 * Called on model switch as a safety net to prevent stale contexts.
 */
export function resetDynamicContexts(initialContexts?: string[]): void {
  _activeContexts = new Set([...(initialContexts ?? []), ..._bootContexts]);
  _notify();
}

// ─── Rule Registration ──────────────────────────────────────────────────

/**
 * Register (or override) a visibility rule for a named UI element.
 * Later calls overwrite earlier rules for the same ID.
 *
 * Notifies at once, so it must not run during render: SlotRenderer stages its
 * slot rules with {@link stageUIElementRule} and publishes them after commit.
 * No-op when the rule object is unchanged (same reference).
 */
export function registerUIElement(id: string, rule: UIVisibilityRule): void {
  if (_registeredRules.get(id) === rule) return; // unchanged → no notify
  _registeredRules.set(id, rule);
  _ruleVersion++;
  _notify(); // trigger re-evaluation in subscribed components
}

/** Rule changes staged during a render and not yet published (see {@link stageUIElementRule}). */
let _pendingRuleChanges = 0;

/**
 * Store a rule WITHOUT notifying, for callers that run during render (SlotRenderer). A notify
 * there updates other components mid-render ("Cannot update a component while rendering a
 * different component", and with re-registered plugins it could cascade into "Maximum update
 * depth exceeded", 05.12.2026). The caller publishes after commit with {@link publishUIElementRules}.
 * Returns true when the rule changed.
 */
export function stageUIElementRule(id: string, rule: UIVisibilityRule): boolean {
  if (_registeredRules.get(id) === rule) return false; // unchanged (same reference)
  _registeredRules.set(id, rule);
  _ruleVersion++;
  _pendingRuleChanges++;
  return true;
}

/**
 * Publish staged rule changes to subscribers (useUIVisible re-evaluates). The active-context
 * snapshot is NOT replaced: no context changed, and the SlotRenderer that staged the rule
 * already rendered with it, so the other SlotRenderers (distinct ids) need no re-render.
 */
export function publishUIElementRules(): void {
  if (_pendingRuleChanges === 0) return;
  _pendingRuleChanges = 0;
  _storeVersion++;
  for (const fn of _listeners) fn();
}

/**
 * Register `rule` as the code-declared default for `id` unless a rule already
 * exists (a deployment override or an earlier default wins) — the non-React
 * twin of what {@link useUIVisible} does on its first call. No notification:
 * the effective visibility of an id nobody had registered does not change for
 * any subscriber that already evaluated it through `useUIVisible`.
 */
export function ensureUIElementRule(id: string, rule: UIVisibilityRule): void {
  if (!_registeredRules.has(id)) _registeredRules.set(id, rule);
}

/** The rule currently registered for `id` (config override or code default), if any. */
export function getUIElementRule(id: string): UIVisibilityRule | undefined {
  return _registeredRules.get(id);
}

// ─── Visibility Evaluation (Pure Function) ──────────────────────────────

/**
 * Evaluate whether a UI element should be visible given the active contexts.
 *
 * Precedence:
 *   1. Unknown element (no rule) → visible
 *   2. `shownOnlyInAny` defined and NO listed context active → hidden (OR gate)
 *   3. `shownOnlyIn` defined and not ALL listed contexts active → hidden
 *   4. `hiddenIn` — if ANY listed context is active → hidden
 *   5. Otherwise → visible
 */
export function isUIElementVisible(id: string, contexts: ReadonlySet<string>): boolean {
  if (isUiHidden(id)) return false;
  const panel = getViewLockPolicy().panels?.[id];
  if (panel === false) return false;
  const rule = _registeredRules.get(id);
  if (!rule) return true; // no rule = always visible
  return evaluateVisibilityRule(rule, contexts, id);
}

/**
 * Pure evaluator for an arbitrary `UIVisibilityRule` against the active
 * contexts — same precedence as `isUIElementVisible` but operates on a rule
 * object directly, no registration / id required.
 *
 * Use this in places that hold rules inline (e.g. UISlotEntry.visibilityRule)
 * and want to gate rendering without going through the registry.
 */
export function evaluateVisibilityRule(
  rule: UIVisibilityRule,
  contexts: ReadonlySet<string>,
  id?: string,
): boolean {
  if (id && isUiHidden(id)) return false;
  const panel = id ? getViewLockPolicy().panels?.[id] : undefined;
  if (panel === false) return false;
  if (rule.shownOnlyInAny && rule.shownOnlyInAny.length > 0) {
    const anyPresent = rule.shownOnlyInAny.some((c) => contexts.has(c));
    if (!anyPresent) return false;
  }
  if (rule.shownOnlyIn && rule.shownOnlyIn.length > 0) {
    const allPresent = rule.shownOnlyIn.every((c) => contexts.has(c));
    if (!allPresent) return false;
  }
  if (rule.hiddenIn && rule.hiddenIn.length > 0) {
    for (const c of rule.hiddenIn) {
      if (c === 'mode:viewer' && panel === true) continue;
      if (contexts.has(c)) return false;
    }
  }
  return true;
}

// ─── React Hooks ────────────────────────────────────────────────────────

/**
 * Subscribe to store changes (useSyncExternalStore compatible).
 * Exported as `_subscribe` for testing.
 */
export function _subscribe(listener: () => void): () => void {
  _listeners.add(listener);
  return () => { _listeners.delete(listener); };
}

export function subscribeVisibility(listener: () => void): () => void {
  const offContext = _subscribe(listener);
  const offPolicy = subscribeViewLockPolicy(listener);
  return () => { offContext(); offPolicy(); };
}

/**
 * React hook: returns whether a UI element is visible in the current context.
 *
 * If a `rule` is provided and the element is not yet registered, it registers
 * the rule as the default (code-declared default, can be overridden by config).
 */
export function useUIVisible(id: string, rule?: UIVisibilityRule): boolean {
  // Register default rule on first call (idempotent — later config overrides win)
  if (rule && !_registeredRules.has(id)) {
    _registeredRules.set(id, rule);
  }

  const visible = () => isUIElementVisible(id, _snapshot);
  return useSyncExternalStore(subscribeVisibility, visible, visible);
}

/** Document presentation only. Independent of mode, trust and edit/export locks. */
export const RECEIVER_CONTEXT = 'receiver';

const WORKSPACE_CHROME = 'workspace-chrome';
const WORKSPACE_RULE = { hiddenIn: [RECEIVER_CONTEXT] };

export function useWorkspaceChrome(): boolean {
  return useUIVisible(WORKSPACE_CHROME, WORKSPACE_RULE);
}

/** The same presentation rule for the non-React view cube. */
export function isWorkspaceChromeVisible(): boolean {
  ensureUIElementRule(WORKSPACE_CHROME, WORKSPACE_RULE);
  return isUIElementVisible(WORKSPACE_CHROME, getActiveContexts());
}

/** React hook: returns the current set of active contexts. */
export function useActiveContexts(): ReadonlySet<string> {
  return useSyncExternalStore(
    _subscribe,
    () => _snapshot,
  );
}

// ─── Test Helpers ───────────────────────────────────────────────────────

/** Test-only: reset all state for test isolation. */
export function _resetStore(): void {
  gameViews.clear();
  _activeContexts = new Set();
  _registeredRules = new Map();
  _snapshot = new Set();
  _storeVersion = 0;
  _ruleVersion = 0;
  _pendingRuleChanges = 0;
  _listeners.clear();
}
