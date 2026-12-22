// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Hierarchy sections below one viewer's tree (plan-2741 P1, plugins 10/11).
 * The host loads each section body on render (ui-surfaces 10).
 *
 * Lifecycle per viewer (profile `hierarchy-sections` in tests/fixtures/seam-surface.json):
 *  - Lower `order` comes first (default 100). Ties keep the id's first registration
 *    position, even after disabling and re-enabling the owner (ui-surfaces 3).
 *  - Late registrations notify subscribers immediately.
 *  - The idempotent disposer releases only its own entry. An owner can release
 *    its entries with `unregisterHierarchySections(viewer, owner)`. With plugin
 *    events, confirmed disable or removal releases that source's entries for
 *    the owner automatically (ui-surfaces 6).
 *  - Model clear keeps installation-scoped entries. The next registry read
 *    drops entries from disposed sources or all entries if the viewer was disposed.
 *  - A body that finishes loading after release or replacement is discarded.
 */

import type { ComponentType } from 'react';
import type { RVViewer } from '../rv-viewer';

export interface HierarchySectionProps {
  readonly viewer: RVViewer;
  readonly sectionId: string;
}

export interface HierarchySection {
  readonly id: string;
  /** Placeholder until the body renders its own content. */
  readonly title: string;
  readonly order?: number;
  readonly load: () => Promise<ComponentType<HierarchySectionProps>>;
}

export interface HierarchySectionEvents {
  on(event: 'plugins-changed', listener: (event: { kind: string; id: string; pending?: true }) => void): () => void;
  readonly isDisposed?: boolean;
}

export interface HierarchySectionOwner {
  readonly id: string;
  readonly events?: HierarchySectionEvents;
}

export interface HierarchySectionEntry extends HierarchySection {
  readonly order: number;
  readonly owner: string;
  readonly source?: HierarchySectionEvents;
  readonly revision: number;
}

function createRegistry(viewer: RVViewer) {
  const entries = new Map<string, HierarchySectionEntry>();
  // Keep the first position across off/on, even while the id has no entry.
  const positions = new Map<string, number>();
  const subscriptions = new Map<HierarchySectionEvents, () => void>();
  const listeners = new Set<() => void>();
  let version = 0;
  let snapshot: readonly HierarchySectionEntry[] = [];

  function notify() {
    for (const listener of [...listeners]) {
      try { listener(); } catch (error) { console.error('[hierarchy-sections] listener failed:', error); }
    }
  }

  function publish(defer = false) {
    version++;
    snapshot = [...entries.values()].sort((a, b) =>
      a.order - b.order || positions.get(a.id)! - positions.get(b.id)!);
    for (const [source, off] of subscriptions) {
      if (snapshot.some((entry) => entry.source === source)) continue;
      subscriptions.delete(source);
      off();
    }
    if (defer) queueMicrotask(notify);
    else notify();
  }

  // RVViewer.dispose sets isDisposed without a plugin removal event. Purge on
  // access, including async completion, and never notify during a React read.
  function read() {
    if (viewer.isDisposed) {
      positions.clear();
      entries.clear();
    } else {
      for (const entry of snapshot) {
        if (entry.source?.isDisposed) entries.delete(entry.id);
      }
    }
    if (entries.size !== snapshot.length) publish(true);
    return snapshot;
  }

  function release(owner: string, source?: HierarchySectionEvents) {
    for (const entry of read()) {
      if (entry.owner === owner && (!source || entry.source === source)) entries.delete(entry.id);
    }
    if (entries.size !== snapshot.length) publish();
  }

  function add(section: HierarchySection, owner: string | HierarchySectionOwner) {
    read();
    const source = typeof owner === 'string' ? undefined : owner.events;
    if (viewer.isDisposed || source?.isDisposed) return () => {};
    if (!section.id) throw new Error('hierarchy section: id is required');
    if (!positions.has(section.id)) positions.set(section.id, positions.size);
    const entry: HierarchySectionEntry = {
      ...section, order: section.order ?? 100, owner: typeof owner === 'string' ? owner : owner.id,
      revision: version + 1, ...(source ? { source } : {}),
    };
    if (source && !subscriptions.has(source)) {
      subscriptions.set(source, source.on('plugins-changed', (event) => {
        if (!event.pending && (event.kind === 'user-disabled' || event.kind === 'removed')) {
          release(event.id, source);
        }
      }));
    }
    entries.set(entry.id, entry);
    publish();
    return () => {
      if (entries.get(entry.id) !== entry) return;
      entries.delete(entry.id);
      publish();
    };
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return { add, release, read, subscribe };
}

const registries = new WeakMap<RVViewer, ReturnType<typeof createRegistry>>();
function registry(viewer: RVViewer) {
  let store = registries.get(viewer);
  if (!store) {
    store = createRegistry(viewer);
    registries.set(viewer, store);
  }
  return store;
}

/** Replacing an id preserves its position and invalidates its old disposer. */
export function registerHierarchySection(
  viewer: RVViewer, section: HierarchySection, owner: string | HierarchySectionOwner,
): () => void {
  return registry(viewer).add(section, owner);
}

export function unregisterHierarchySections(viewer: RVViewer, owner: string | HierarchySectionOwner): void {
  if (typeof owner === 'string') registry(viewer).release(owner);
  else registry(viewer).release(owner.id, owner.events);
}

/** A stable snapshot per revision for useSyncExternalStore. */
export function hierarchySections(viewer: RVViewer): readonly HierarchySectionEntry[] {
  return registry(viewer).read();
}

export function subscribeHierarchySections(viewer: RVViewer, listener: () => void): () => void {
  return registry(viewer).subscribe(listener);
}

/** Only this entry's revision matters. A late sibling must not cancel the load. */
export async function loadHierarchySectionBody(viewer: RVViewer, entry: HierarchySectionEntry) {
  const body = await entry.load();
  return hierarchySections(viewer).includes(entry) ? body : null;
}
