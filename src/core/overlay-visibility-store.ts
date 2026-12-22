// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, writeLocalStorage } from './rv-safe-storage';

/**
 * overlay-visibility-store.ts — central registry for 3D-overlay category
 * visibility in the WebViewer.
 *
 * The viewer draws many independent overlays over/inside the 3D scene:
 * tooltips, gizmos, status/alarm badges, signal chips, highlights and markers.
 * This store is the single source of truth for which overlay CATEGORIES the
 * user has switched off, plus which categories currently have live producers
 * ("present"). The "Overlays" section of the Display panel reads it; producers
 * across three mechanisms react to it:
 *   1. GizmoOverlayManager (tags each handle with a category)
 *   2. own-geometry plugins (drive-axis, highlight, outline, source-marker, …)
 *   3. React DOM overlays (tooltip layer, status panels, signal chips)
 *
 * Design (plan-250):
 * - VANILLA module (NO react import) so engine code (rv-gizmo-manager) can
 *   import it without pulling react into the engine chunk. The react binding
 *   lives separately in `src/hooks/use-overlay-visible.ts`. This mirrors the
 *   `rv-error-store.ts` layering convention.
 * - Two state axes: `hidden` (user prefs, persisted to localStorage) and
 *   `present` (runtime refcount, NOT persisted). BOTH must trigger a rerender,
 *   so the snapshot carries a `version` counter that bumps on every mutation —
 *   otherwise a pure present-change would leave the `state` reference unchanged
 *   and `useSyncExternalStore` would skip the update.
 *   Model-load automatic defaults are a third, non-persisted input to effective
 *   visibility. Explicit choices (including redundant ON/OFF) always override them.
 * - `getOverlaySnapshot()` returns a STABLE reference until the next mutation
 *   (never a freshly-built object per call), so useSyncExternalStore does not
 *   loop. Unknown persisted category ids default to visible (forward-compat).
 */

/** The overlay categories, in panel display order. */
export type OverlayCategory =
  | 'motionTargets'
  | 'tooltips'    // 3D tooltip system (Drive/MU/Pipe/Tank/Sensor)
  | 'gizmos'      // drive-axis (rotation ring), drive-gizmo tint
  | 'robot-paths'
  | 'colliders'   // authoring BoxCollider boxes (sensors, sinks, physics zones)
  | 'status'      // error/safety-door badges, sensor states, status panels
  | 'signals'     // 3D signal dots + DOM signal chips
  | 'highlights'  // hover/selection highlight, outline
  | 'selection-outline' // additional hover/selection silhouette over the overlay fill
  | 'markers'     // source markers, snap markers
  | 'connections' // typed-connection cables (plan-259 link-line gizmos)
  | 'ribbon-preview' // editor-only ribbon definition overlays
  | 'labels'      // authored WebLabel text, Billboard + Plate (plan-529)
  | 'mu-data-labels' // MU data (plan-2361)
  | 'safety-fields' // AGV scanner warning / protective fields (plan-558) — default OFF
  | 'trace-blocked'   // congestion trace: blocked share along the path network (plan-629) — default OFF
  | 'trace-utilization'; // congestion trace: occupied share along the path network (plan-629) — default OFF

export interface OverlayCategoryMeta {
  id: OverlayCategory;
  label: string;
  /** Hidden until the user shows it once (persisted as `shown`). */
  defaultHidden?: boolean;
}

/** Fixed catalog — order = display order in the panel. */
export const OVERLAY_CATEGORIES: readonly OverlayCategoryMeta[] = [
  // Visible by default since plan-2562 (same triad look as robot path points); a stored user choice still wins.
  { id: 'motionTargets', label: 'Motion targets' },
  { id: 'tooltips', label: 'Tooltips' },
  { id: 'gizmos', label: 'Gizmos' },
  { id: 'robot-paths', label: 'Robot paths' },
  { id: 'colliders', label: 'Colliders' },
  { id: 'status', label: 'Status & Alarms' },
  { id: 'signals', label: 'Signal chips' },
  { id: 'highlights', label: 'Highlights' },
  // The silhouette costs ~5 ms/frame on large models (Thomas 28.11., option c).
  // Model load supplies an automatic default there; an explicit user choice always wins.
  { id: 'selection-outline', label: 'Selection outline' },
  { id: 'markers', label: 'Markers' },
  { id: 'connections', label: 'Connections' },
  { id: 'ribbon-preview', label: 'Ribbon preview' },
  { id: 'labels', label: 'Labels' },
  { id: 'mu-data-labels', label: 'MU data labels', defaultHidden: true },
  { id: 'safety-fields', label: 'Safety fields', defaultHidden: true },
  { id: 'trace-blocked', label: 'Blockage trace', defaultHidden: true },
  { id: 'trace-utilization', label: 'Utilization trace', defaultHidden: true },
];

const VALID_IDS = new Set<OverlayCategory>(OVERLAY_CATEGORIES.map((c) => c.id));
const DEFAULT_HIDDEN: readonly OverlayCategory[] = OVERLAY_CATEGORIES.filter((c) => c.defaultHidden).map((c) => c.id);

export interface OverlayVisibilityState {
  /** Categories the user has hidden. Persisted. Unknown/new categories are
   *  absent → default visible (forward-compatible). The public snapshot includes
   *  effective automatic defaults as well; those defaults are never persisted. */
  hidden: ReadonlySet<OverlayCategory>;
  /** Present categories (refcount > 0), in catalog order. NOT persisted. */
  present: readonly OverlayCategoryMeta[];
  /** Bumped on EVERY mutation so getSnapshot yields a new reference whenever
   *  anything changed (hidden OR present). */
  version: number;
}

const STORAGE_KEY = 'rv-overlay-visibility';

// ─── Internal mutable state ────────────────────────────────────────────

/**
 * Parse a persisted store blob into the set of hidden category ids. Pure &
 * exported for tests (the module-level singleton makes the load path otherwise
 * hard to exercise). Unknown/new ids are dropped so a newer catalog never
 * breaks an older saved set (forward-compat: unknown = default visible).
 */
export function parseStoredHidden(raw: string | null): OverlayCategory[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { hidden?: unknown };
    if (!Array.isArray(parsed.hidden)) return [];
    return parsed.hidden.filter((id): id is OverlayCategory =>
      typeof id === 'string' && VALID_IDS.has(id as OverlayCategory));
  } catch {
    return [];
  }
}

const stored = readLocalStorage(STORAGE_KEY);
const hidden = new Set<OverlayCategory>(resolveStoredHidden(stored));
const explicit = new Set<OverlayCategory>(parseStoredExplicit(stored));
/** Model-scoped defaults, never persisted or dispatched as user commands. */
const automatic = new Map<OverlayCategory, boolean>();
/** category → number of live producers. */
const refcount = new Map<OverlayCategory, number>();
let version = 0;
let snapshot: OverlayVisibilityState = buildSnapshot();
const listeners = new Set<() => void>();

/**
 * Default-hidden categories the user has explicitly SHOWN (persisted as
 * `shown`). Pure & exported for tests. Unknown ids and categories that are not
 * default-hidden are dropped.
 */
export function parseStoredShown(raw: string | null): OverlayCategory[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { shown?: unknown };
    if (!Array.isArray(parsed.shown)) return [];
    return parsed.shown.filter((id): id is OverlayCategory =>
      typeof id === 'string' && DEFAULT_HIDDEN.includes(id as OverlayCategory));
  } catch {
    return [];
  }
}

/** The hidden set from a stored blob: explicit hides + default-hidden categories never shown. */
export function resolveStoredHidden(raw: string | null, automaticHidden: readonly OverlayCategory[] = []): OverlayCategory[] {
  const out = parseStoredHidden(raw);
  const shown = parseStoredShown(raw);
  for (const id of DEFAULT_HIDDEN) if (!shown.includes(id) && !out.includes(id)) out.push(id);
  const choices = parseStoredExplicit(raw);
  for (const id of automaticHidden) if (!choices.includes(id) && !out.includes(id)) out.push(id);
  return out;
}

/** Legacy blobs have no choice records: preserve their hides and shows as preferences.
 *  An inherited legacy hide cannot be distinguished from an explicit one.
 *  New blobs record explicit choices separately, including a redundant ON or OFF. */
export function parseStoredExplicit(raw: string | null): OverlayCategory[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { explicit?: unknown; shown?: unknown };
    if (Array.isArray(parsed.explicit)) return parsed.explicit.filter((id): id is OverlayCategory =>
      typeof id === 'string' && VALID_IDS.has(id as OverlayCategory));
    const shown = Array.isArray(parsed.shown) ? parsed.shown.filter((id): id is OverlayCategory =>
      typeof id === 'string' && VALID_IDS.has(id as OverlayCategory)) : [];
    return [...new Set([...parseStoredHidden(raw), ...shown])];
  } catch {
    return [];
  }
}

function persist(): void {
  try {
    const shown = DEFAULT_HIDDEN.filter((id) => !hidden.has(id));
    writeLocalStorage(STORAGE_KEY, JSON.stringify({ hidden: [...hidden], shown, explicit: [...explicit] }));
  } catch {
    /* ignore quota / unavailable */
  }
}

function buildSnapshot(): OverlayVisibilityState {
  return {
    hidden: new Set(OVERLAY_CATEGORIES.filter(c => !isOverlayVisible(c.id)).map(c => c.id)),
    present: OVERLAY_CATEGORIES.filter((c) => (refcount.get(c.id) ?? 0) > 0),
    version,
  };
}

/** Rebuild the cached snapshot exactly once per mutation and notify. */
function commit(): void {
  version++;
  snapshot = buildSnapshot();
  for (const cb of listeners) cb();
}

// ─── Non-React reads (engine / plugins) ────────────────────────────────

/** True when the category is currently visible (not user-hidden).
 *  Includes a model's automatic default when the user has made no explicit choice. */
export function isOverlayVisible(cat: OverlayCategory): boolean {
  if (!explicit.has(cat) && automatic.has(cat)) return automatic.get(cat)!;
  return !hidden.has(cat);
}

export function hasExplicitOverlayChoice(cat: OverlayCategory): boolean {
  return explicit.has(cat);
}

/** Load-time policy only. Null restores the catalog default; user choices win. */
export function setOverlayAutomaticDefault(cat: OverlayCategory, visible: boolean | null): void {
  const before = isOverlayVisible(cat);
  if (visible === null) automatic.delete(cat); else automatic.set(cat, visible);
  if (before !== isOverlayVisible(cat)) commit();
}

/** The set of user-hidden categories (stable ref until the next change).
 *  Includes effective automatic hides, matching the snapshot and both overlay menus. */
export function getHiddenOverlays(): ReadonlySet<OverlayCategory> {
  return snapshot.hidden;
}

// ─── Mutation (UI) ─────────────────────────────────────────────────────

/** Show/hide a category (persisted). No-op when already in the wanted state.
 *  Even a redundant choice is recorded, so a later model cannot override it. */
export function setOverlayVisible(cat: OverlayCategory, visible: boolean): void {
  const before = isOverlayVisible(cat);
  const alreadyChosen = explicit.has(cat) && !hidden.has(cat) === visible;
  if (alreadyChosen) return;
  explicit.add(cat);
  if (visible) hidden.delete(cat);
  else hidden.add(cat);
  persist();
  if (before !== isOverlayVisible(cat)) commit();
}

/** Show every category (clears the hidden set). No-op when nothing is hidden.
 *  This is an explicit ON for every category, including automatic defaults. */
export function showAllOverlays(): void {
  const changed = snapshot.hidden.size > 0;
  hidden.clear();
  for (const cat of OVERLAY_CATEGORIES) explicit.add(cat.id);
  persist();
  if (changed) commit();
}

// ─── Presence refcount (producers) ─────────────────────────────────────

/** A producer of `cat` appeared in the scene (++refcount). */
export function registerOverlayProducer(cat: OverlayCategory): void {
  const prev = refcount.get(cat) ?? 0;
  refcount.set(cat, prev + 1);
  if (prev === 0) commit(); // presence changed 0 → 1
}

/** A producer of `cat` left the scene (--refcount, clamped at 0). */
export function unregisterOverlayProducer(cat: OverlayCategory): void {
  const prev = refcount.get(cat) ?? 0;
  if (prev <= 0) return;
  const next = prev - 1;
  refcount.set(cat, next);
  if (next === 0) commit(); // presence changed 1 → 0
}

/** Reset all producer refcounts to 0 (safety net; tests). Does NOT touch the
 *  persisted `hidden` set (user preference survives). */
export function resetOverlayProducers(): void {
  if (refcount.size === 0) return;
  refcount.clear();
  commit();
}

// ─── Snapshot + subscription (framework-neutral) ───────────────────────

/** Current snapshot — stable reference until the next mutation. Safe as the
 *  `getSnapshot` for useSyncExternalStore. */
export function getOverlaySnapshot(): OverlayVisibilityState {
  return snapshot;
}

/** Subscribe to any change. Returns an unsubscribe function. Used by both the
 *  engine (GizmoOverlayManager, plugins) and the React hook. */
export function subscribeOverlayVisibility(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** TEST ONLY: simulate a fresh page's store initialization from localStorage.
 *  Browser ESM modules are cached even after vi.resetModules(). Keep subscribers
 *  attached so command implementations and policy tests still use this same store. */
export function _reloadOverlayVisibilityForTests(): void {
  if (import.meta.env.MODE !== 'test') {
    throw new Error('_reloadOverlayVisibilityForTests() is only available in tests');
  }
  const raw = readLocalStorage(STORAGE_KEY);
  hidden.clear();
  for (const id of resolveStoredHidden(raw)) hidden.add(id);
  explicit.clear();
  for (const id of parseStoredExplicit(raw)) explicit.add(id);
  automatic.clear();
  refcount.clear();
  commit();
}
