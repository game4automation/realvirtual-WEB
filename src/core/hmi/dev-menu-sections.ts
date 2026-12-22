// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Dev-menu sections — the generic seam for extra sections in the dev toolbar
 * popover (plan-2700 P1, contract-plugins 10/11, contract-ui-surfaces 1).
 *
 * A dev-only tool (the design lab, any later one) registers a thin entry
 * `{ id, title, order, load }`; the host in `DevToolbarPopover` renders the
 * registered sections below its fixed ones, sorted, keyed by id, and loads a
 * section's body only when the popover opens (ui-surfaces 10). The popover
 * exists only on the dev server (`RV_SERVE_INFO !== null`), so a build renders
 * none of this; the registry itself holds no UI.
 *
 * Lifecycle (seam profile `dev-menu-sections` in tests/fixtures/seam-surface.json):
 *  - order: `order` (lower first, default 100), ties keep the first registration
 *    of an id, and an id registered again (owner switched off and on) returns to
 *    its own place (contract-ui-surfaces 3).
 *  - late registration: visible immediately (subscribers are notified).
 *  - release: the returned disposer (idempotent), `unregisterDevMenuSections(owner)`,
 *    and — for an owner given with its plugin events — automatically when that
 *    plugin is user-disabled or removed, scoped to that event source, and when the
 *    source reports `isDisposed` (viewer shutdown disposes plugins without a
 *    `removed` notification) (ui-surfaces 6, plugins 11). Model clear keeps them:
 *    a dev section is installation-scoped presentation, like a declared slot.
 *  - a `load()` that settles after its entry was released renders nothing.
 */

import type { ComponentType } from 'react';

/** Default sort value of a section (contract-ui-surfaces 3). */
export const DEV_MENU_SECTION_DEFAULT_ORDER = 100;

/** One dev-menu section: a thin entry; the body arrives through `load`. */
export interface DevMenuSection {
  /** Stable identity: the host's React key and the place after off/on. */
  readonly id: string;
  /** Section heading (English, contract-plugins 7). */
  readonly title: string;
  /** Lower first, default 100. */
  readonly order?: number;
  /** Loads the section body; called when the dev menu renders the section. */
  readonly load: () => Promise<ComponentType>;
}

/**
 * What the owner's release follows: the plugin's `plugins-changed` notification and,
 * when the source has one, its `isDisposed` flag (the viewer's shutdown disposes the
 * plugins without a `removed` notification; RVViewer exposes `isDisposed`).
 */
export interface DevMenuSectionEvents {
  on(event: 'plugins-changed', listener: (event: { kind: string; id: string; pending?: true }) => void): () => void;
  readonly isDisposed?: boolean;
}

/** The registering plugin/feature: its id, and optionally its events for automatic release. */
export interface DevMenuSectionOwner {
  readonly id: string;
  readonly events?: DevMenuSectionEvents;
}

/** A registered section as the host reads it. */
export interface DevMenuSectionEntry extends DevMenuSection {
  readonly owner: string;
  readonly order: number;
  /** The event source the owner registered with (release is scoped to it). */
  readonly source?: DevMenuSectionEvents;
}

const entries = new Map<string, DevMenuSectionEntry>();
/** First registration sequence per id: ties and the place after off/on. Never shrinks. */
const firstSeq = new Map<string, number>();
let seq = 0;
let version = 0;
let snapshot: readonly DevMenuSectionEntry[] = [];
const listeners = new Set<() => void>();
/**
 * One plugins-changed subscription per (owner id, event source) while that pair holds
 * entries: the same plugin id may live in several viewers (and tests), and a release
 * from one source never touches the entries of another.
 */
const ownerFollow = new Map<string, Map<DevMenuSectionEvents, () => void>>();
const OWNER_LEAVES: ReadonlySet<string> = new Set(['user-disabled', 'removed']);

function notify(): void {
  for (const l of [...listeners]) {
    try { l(); } catch { /* a listener never breaks the registry */ }
  }
}

function publish(): void {
  version++;
  snapshot = [...entries.values()].sort((a, b) =>
    a.order - b.order || (firstSeq.get(a.id) ?? 0) - (firstSeq.get(b.id) ?? 0));
  notify();
}

function dropFollow(owner: string, source: DevMenuSectionEvents): void {
  const follows = ownerFollow.get(owner);
  const off = follows?.get(source);
  follows?.delete(source);
  if (follows && follows.size === 0) ownerFollow.delete(owner);
  off?.();
}

function dropFollowIfEmpty(owner: string, source: DevMenuSectionEvents | undefined): void {
  if (!source) return;
  if ([...entries.values()].some((e) => e.owner === owner && e.source === source)) return;
  dropFollow(owner, source);
}

/** Removes the entries of (owner, source); returns whether anything changed. */
function release(owner: string, source: DevMenuSectionEvents | undefined): boolean {
  let changed = false;
  for (const [id, e] of entries) {
    if (e.owner === owner && (source === undefined || e.source === source)) { entries.delete(id); changed = true; }
  }
  if (source) dropFollow(owner, source);
  else for (const src of [...(ownerFollow.get(owner)?.keys() ?? [])]) dropFollow(owner, src);
  return changed;
}

/**
 * Entries whose source was disposed (viewer shutdown without a `removed` notification)
 * are released the next time the registry is read. Listeners hear about it on a
 * microtask, never inside the read (a host may read during render).
 */
function purgeDisposed(): void {
  let changed = false;
  for (const e of [...entries.values()]) {
    if (e.source?.isDisposed && entries.get(e.id) === e) changed = release(e.owner, e.source) || changed;
  }
  if (!changed) return;
  version++;
  snapshot = [...entries.values()].sort((a, b) =>
    a.order - b.order || (firstSeq.get(a.id) ?? 0) - (firstSeq.get(b.id) ?? 0));
  queueMicrotask(notify);
}

/**
 * Registers a dev-menu section for `owner`. Registering an id again replaces the
 * entry and keeps its place. Returns the disposer (idempotent; it releases only
 * the entry it registered).
 */
export function registerDevMenuSection(section: DevMenuSection, owner: string | DevMenuSectionOwner): () => void {
  purgeDisposed();
  const ownerId = typeof owner === 'string' ? owner : owner.id;
  const source = typeof owner === 'string' ? undefined : owner.events;
  if (!section.id) throw new Error('dev-menu section: id is required');
  if (!firstSeq.has(section.id)) firstSeq.set(section.id, seq++);
  const entry: DevMenuSectionEntry = {
    id: section.id,
    title: section.title,
    order: section.order ?? DEV_MENU_SECTION_DEFAULT_ORDER,
    load: section.load,
    owner: ownerId,
    ...(source ? { source } : {}),
  };
  const previous = entries.get(section.id);
  entries.set(section.id, entry);
  // A replaced registration leaves no orphaned subscription behind.
  if (previous) dropFollowIfEmpty(previous.owner, previous.source);
  if (source) {
    let follows = ownerFollow.get(ownerId);
    if (!follows) { follows = new Map(); ownerFollow.set(ownerId, follows); }
    if (!follows.has(source)) {
      follows.set(source, source.on('plugins-changed', (event) => {
        if (event.id === ownerId && !event.pending && OWNER_LEAVES.has(event.kind) && release(ownerId, source)) publish();
      }));
    }
  }
  publish();
  return () => {
    if (entries.get(section.id) !== entry) return;
    entries.delete(section.id);
    dropFollowIfEmpty(ownerId, source);
    publish();
  };
}

/**
 * Releases the sections of `owner` (ui-surfaces 6) - of every source, or only those
 * registered with `source`; other owners keep theirs.
 */
export function unregisterDevMenuSections(owner: string, source?: DevMenuSectionEvents): void {
  if (release(owner, source)) publish();
}

/** The registered sections in render order (a stable snapshot per version). */
export function devMenuSections(): readonly DevMenuSectionEntry[] {
  purgeDisposed();
  return snapshot;
}

/** Revision counter for `useSyncExternalStore`. */
export function devMenuSectionsVersion(): number {
  purgeDisposed();
  return version;
}

/** Subscribe to registry changes; returns the unsubscribe. */
export function subscribeDevMenuSections(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Is this exact entry still registered (and its source not disposed)? */
export function isDevMenuSectionCurrent(entry: DevMenuSectionEntry): boolean {
  purgeDisposed();
  return entries.get(entry.id) === entry;
}

/**
 * Loads an entry's body. Resolves `null` when the entry was released (or
 * replaced, or its source disposed) while `load()` ran: a late body renders nothing.
 */
export async function loadDevMenuSectionBody(entry: DevMenuSectionEntry): Promise<ComponentType | null> {
  const body = await entry.load();
  return isDevMenuSectionCurrent(entry) ? body : null;
}
