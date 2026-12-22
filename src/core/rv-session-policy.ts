// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-session-policy.ts — "session only" (plan-2852 P1b A, D27/D29).
 *
 * A project may declare `app: { sessionOnly: true }` in its `project.json` (or an app profile may
 * carry `sessionOnly`). While it holds, the page keeps NOTHING in the browser: no draft, no
 * autosave, no resume, no recents, no byte cache, no browser project. Data other sessions left
 * behind stays exactly where it is — it is neither read, offered, nor deleted.
 *
 * The policy belongs to the App session, not to a document (D29): it is installed when the project
 * is resolved (before the first restore or draft decision) and survives every document switch.
 *
 * This module is a leaf (no imports) so the lowest storage layers can ask it without a cycle and
 * without costing the startup bundle anything.
 *
 * Also here, because it is the same session concept: the "unload" bookkeeping. While sessionOnly
 * holds, `beforeunload` warns when the document differs from the last loaded or downloaded state
 * ({@link markSessionClean} / {@link markSessionDirty}); the document layer answers the structural
 * question ("does the state differ from the clean point?"), so undo back to it warns no more.
 */

let manifestHolds = false;
const profileHolds = new Set<object>();
const listeners = new Set<() => void>();
let revision = 0;

function changed(): void {
  revision++;
  if (!manifestHolds && profileHolds.size === 0) sessionOrigin = null; // the start document belongs to the policy's lifetime

  for (const listener of [...listeners]) {
    try { listener(); } catch (e) { console.error('[rv-session-policy] subscriber failed:', e); }
  }
}

/** The reason every refused write reports (never shown as a banner). */
export const SESSION_ONLY_REASON = 'This application keeps nothing in the browser.';

/** True while the page runs session-only: nothing is written, deleted, restored or offered. */
export function isSessionOnly(): boolean {
  return manifestHolds || profileHolds.size > 0;
}

/** Snapshot counter for `useSyncExternalStore`-style readers. */
export const sessionPolicyVersion = (): number => revision;
export function subscribeSessionPolicy(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * The project manifest's decision (`app.sessionOnly`), set when a project is resolved/adopted and
 * cleared when it closes. Only a literal `true` counts; every other value, and no `app`, means off.
 */
export function manifestAsksSessionOnly(manifest: { app?: unknown } | null | undefined): boolean {
  const app = manifest?.app;
  return app !== null && typeof app === 'object' && (app as { sessionOnly?: unknown }).sessionOnly === true;
}

export function setManifestSessionOnly(manifest: { app?: unknown } | null | undefined): void {
  const on = manifestAsksSessionOnly(manifest);
  if (on === manifestHolds) return;
  manifestHolds = on;
  changed();
}

/** An app profile layer asking for session-only; the returned release is idempotent. */
export function holdProfileSessionOnly(): () => void {
  const hold = {};
  profileHolds.add(hold);
  changed();
  return () => { if (profileHolds.delete(hold)) changed(); };
}

// ─── Storage-key gate (localStorage families of the document/project domain) ─────────────

/**
 * localStorage key families that carry documents, drafts, pointers, resume, recents or project
 * navigation. Settings and UI preferences are not in this list: they are not "work".
 */
const SESSION_BLOCKED_KEY_PREFIXES: readonly string[] = [
  'rv-scenes/', 'rv-scenes-retired/', 'rv-scene-glb/', 'rv-scene-owner/',
  'rv-project/', 'rv-doc-alias/', 'rv-layouts/', 'rv-layouts-index', 'rv-layout-autosave',
  'rv-document', 'rv-migration/', 'rv-webviewer-fast-index', 'rv-webviewer-last-model',
];

/**
 * A key the OWNING module declares itself (the one module that names it; plan-716 keeps the scene catalogue
 * index in `rv-scene-storage`). The policy never spells such a key: the owner registers it when it loads.
 */
const ownerBlockedKeys = new Set<string>();
export function registerSessionBlockedKey(key: string): void {
  ownerBlockedKeys.add(key);
}

/** True when `key` belongs to a family a session-only page neither writes nor deletes. */
export function isSessionBlockedKey(key: string): boolean {
  return SESSION_BLOCKED_KEY_PREFIXES.some(prefix => key.startsWith(prefix)) || ownerBlockedKeys.has(key);
}

/** Gate for a storage write/removal of `key`: true = refuse it. */
export function refusesKeyWrite(key: string): boolean {
  return isSessionOnly() && isSessionBlockedKey(key);
}

/** Gate for a storage READ of `key`: foreign data is neither loaded nor offered (same families as writes). */
export const refusesKeyRead = refusesKeyWrite;

// ─── Session byte store (CAD import / replay without a persistent cache) ─────────────────

const sessionBytes = new Map<string, ArrayBuffer>();

/** Keep converted bytes for this page's lifetime only (CAD replay while sessionOnly). */
export function putSessionBytes(key: string, bytes: ArrayBuffer): void {
  sessionBytes.set(key, bytes);
}

/** Bytes put earlier in this page's lifetime, or null. */
export function getSessionBytes(key: string): ArrayBuffer | null {
  return sessionBytes.get(key) ?? null;
}

// ─── Unload bookkeeping ───────────────────────────────────────────────────────────────────

/**
 * Answers "does the document differ from its clean point?" for the state the unload guard asks
 * about. The scene store registers it; the documents of the editor may add their own.
 */
type DirtyProbe = () => boolean;
type CleanMarker = () => void;
const dirtyProbes = new Set<DirtyProbe>();
const cleanMarkers = new Set<CleanMarker>();
let forcedDirty = false;

/** A document layer adds its structural dirty question; the release removes it. */
export function attachSessionDirtyProbe(probe: DirtyProbe, markClean?: CleanMarker): () => void {
  dirtyProbes.add(probe);
  if (markClean) cleanMarkers.add(markClean);
  return () => { dirtyProbes.delete(probe); if (markClean) cleanMarkers.delete(markClean); };
}

/**
 * The state was just loaded or downloaded successfully: it is the new clean point. Call it only
 * after the download actually succeeded; a failed download leaves the warning where it was.
 */
export function markSessionClean(): void {
  forcedDirty = false;
  for (const mark of [...cleanMarkers]) {
    try { mark(); } catch (e) { console.warn('[rv-session-policy] clean marker failed:', e); }
  }
  changed();
}

/** State the document layer cannot see changed (e.g. a failed download): the warning stays on. */
export function markSessionDirty(): void {
  forcedDirty = true;
  changed();
}

/**
 * A different document just became the working state (open, load, reset): whatever a failed download
 * left on is gone with the old state. The document's own structural dirty answer starts from zero.
 */
export function noteSessionDocumentReplaced(): void {
  if (!forcedDirty) return;
  forcedDirty = false;
  changed();
}

/** True when leaving the page would lose work the user has not downloaded. */
export function sessionHasUnsavedWork(): boolean {
  if (forcedDirty) return true;
  for (const probe of dirtyProbes) {
    try { if (probe()) return true; } catch (e) { console.warn('[rv-session-policy] dirty probe failed:', e); }
  }
  return false;
}

// ─── Start document (what Reset returns to) ──────────────────────────────────────────────

/** The document a session-only page started with (plan-2852 P1b B, D27): project, document, backend. */
export interface SessionOrigin {
  readonly projectId: string | null;
  readonly documentId: string;
  readonly name: string;
  /** The backend object at entry; Reset refuses when another one is current (never a silent switch). */
  readonly backend: object | null;
}

let sessionOrigin: SessionOrigin | null = null;

/** Remember the FIRST project document this session opened. Later opens (Load, Reset) never replace it. */
export function noteSessionOrigin(origin: SessionOrigin): void {
  if (!isSessionOnly() || sessionOrigin) return;
  sessionOrigin = origin;
}

/** The start document, or null before one opened. */
export function getSessionOrigin(): SessionOrigin | null {
  return sessionOrigin;
}

/** @internal Tests only. */
export function _resetSessionPolicyForTest(): void {
  sessionOrigin = null;
  manifestHolds = false;
  profileHolds.clear();
  sessionBytes.clear();
  dirtyProbes.clear();
  cleanMarkers.clear();
  forcedDirty = false;
  changed();
}
