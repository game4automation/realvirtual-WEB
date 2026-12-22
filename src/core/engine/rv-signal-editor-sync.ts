// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Editor ↔ SignalStore sync for PLC signal nodes (plan-589 spike).
 *
 * The loader registers PLC signals once (`registerSignal`). Editor mutations
 * (add/remove component, delete/restore, rename, reparent, field edits and all
 * their undo/redo branches) used to leave the store untouched — characterised
 * in `tests/spike-589-signal-ist.node.test.ts`. This module closes that gap.
 *
 * Identity: the NODE OBJECT, not its path. `registerSignal` records a snapshot
 * `{type, name, path}` per node (`trackedSignalOf`). After a mutation the
 * executor calls {@link syncSignalSubtree} on the subtree it touched; for each
 * node the DESIRED state is derived from what is true NOW:
 *
 *   - the node is live  ⇔ the NodeRegistry has a path for it (a trashed subtree
 *     is unregistered by `_detachToTrash`, a restored one re-registered);
 *   - it carries a `PLC*` extras record;
 *   - its runtime name is `resolveSignalName(node, extras)` — the ONE naming
 *     rule the loader uses too, so the scope is applied exactly once.
 *
 * and diffed against the snapshot. The snapshot holds the OLD path, which is
 * what makes rename / delete work without a pre-mutation hook: the old path can
 * no longer be computed from the node, but it was recorded at registration.
 *
 * Ownership on removal is the store's job (`SignalStore.unregisterPath`): a
 * released path removes the NAME only when neither another model path nor an
 * interface owns it.
 */

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { SignalCatalogChange, SignalStore } from './rv-signal-store';
import { IFACE_PATH_PREFIX } from './rv-signal-store';
import { isReleased } from '../rv-release-gate';
import { refreshInstanceScopePrefixes } from './rv-instance-scope';
import {
  clearSignalScopeChange, forgetPlacementSignal, refreshPlacementSignalProblems, reportSignalScopeChange,
} from './rv-signal-placement-problems';
import {
  SIGNAL_TYPES, reconcileSignalCollision, registerSignal, reportSignalCollisionAt, resolveSignalName,
  setTrackedSignal, signalDisplayFields, trackedSignalOf, type TrackedSignal, updateSignalCommentHint,
} from './rv-signal-construction';

/** The part of the viewer the sync needs. */
export interface SignalSyncHost {
  readonly signalStore: SignalStore | null | undefined;
  readonly registry: NodeRegistry | null | undefined;
}

let _enabled = true;

/** Kill switch — `false` restores the pre-spike executor behaviour (characterisation tests). */
export function setSignalEditorSyncEnabled(on: boolean): void { _enabled = on; }
export function isSignalEditorSyncEnabled(): boolean { return _enabled; }

// ─── Waves: one catalog event per op ────────────────────────────────────────

/**
 * An open wave: its folded catalog change and the names whose ownership moved —
 * their collision problems are reconciled once, when the wave closes and the
 * store has its final state (a mid-wave look would see half a move).
 */
const _waves = new WeakMap<SignalStore, {
  depth: number; change: SignalCatalogChange; touched: Set<string>;
  deferred: Map<Object3D, SignalSyncHost>; flushing?: boolean;
}>();

function emptyChange(): SignalCatalogChange {
  return { registered: [], released: [], removed: [], metaChanged: [], renamed: [] };
}

/** Open a wave; nested waves are folded into the outermost one. */
export function beginSignalSyncWave(store: SignalStore | null | undefined): void {
  if (!store) return;
  const w = _waves.get(store);
  if (w) w.depth++;
  else _waves.set(store, { depth: 1, change: emptyChange(), touched: new Set(), deferred: new Map() });
}

/** Close a wave; the outermost close emits ONE `onCatalogChanged` when anything changed. */
export function endSignalSyncWave(store: SignalStore | null | undefined): void {
  if (!store) return;
  const w = _waves.get(store);
  if (!w) return;
  if (--w.depth > 0) return;
  // A reference-safe trigger rewrites its prefix paths after moving the tree.
  // Resolve only the completed op (or its completed rollback), never that
  // transient state where a legacy prefix path no longer resolves.
  w.flushing = true;
  try { for (const [root, host] of w.deferred) {
    try { syncSignalSubtree(host, root); }
    catch (error) { console.warn('[signal-sync] batch sync failed:', error); }
  } }
  finally { w.deferred.clear(); _waves.delete(store); }
  reconcileCollisions(store, w.touched);
  emit(store, w.change);
}

/** Clear or refresh the collision problems of every name whose owners changed. */
function reconcileCollisions(store: SignalStore, names: Iterable<string>): void {
  for (const name of names) reconcileSignalCollision(store, name);
  if (isReleased('signals.placementLocal')) refreshPlacementSignalProblems(store);
}

function emit(store: SignalStore, change: SignalCatalogChange): void {
  if (change.registered.length + change.released.length
    + change.removed.length + change.metaChanged.length + (change.renamed?.length ?? 0) === 0) return;
  store.notifyCatalogChanged(change);
}

// ─── The sync ───────────────────────────────────────────────────────────────

/** First PLC extras record on a node (the loader registers every one; one per node in practice). */
function plcExtrasOf(node: Object3D): { type: string; data: Record<string, unknown> } | null {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  if (!rv) return null;
  for (const type of SIGNAL_TYPES) {
    const data = rv[type];
    if (data && typeof data === 'object') return { type, data: data as Record<string, unknown> };
  }
  return null;
}

/**
 * Bring the store registrations of every PLC signal node in `root`'s subtree in
 * line with the scene as it is NOW. Idempotent; safe on subtrees without
 * signals (cost: one traverse, one WeakMap lookup per node).
 *
 * Call it AFTER the mutation, with the node object the executor already holds
 * (a trashed root is fine — it is not live, so its signals are released).
 *
 * @returns the change of this call (also folded into an open wave).
 */
export function syncSignalSubtree(host: SignalSyncHost, root: Object3D): SignalCatalogChange {
  const change = emptyChange();
  const store = host.signalStore;
  const registry = host.registry;
  if (!_enabled || !store || !registry) return change;
  const wave = _waves.get(store);
  if (isReleased('signals.placementLocal') && store.hasPendingRename && wave && !wave.flushing) {
    wave.deferred.set(root, host);
    return change;
  }
  // A rename or PrefixNode edit can change every descendant marker's prefix.
  // Invalidate before ANY signal is resolved, on apply and history replay alike.
  if (isReleased('signals.placementLocal')) refreshInstanceScopePrefixes(registry);
  const touched = new Set<string>();

  root.traverse((node) => {
    let tracked = trackedSignalOf(store, node);
    const path = registry.getPathForNode(node);
    const ext = path !== null ? plcExtrasOf(node) : null;

    if (ext && path !== null) {
      // P1: Global edits persist immediately, but do not rename a live signal.
      // Resolve against the registration snapshot until a fresh load binds it.
      const desiredName = resolveSignalName(node, ext.data, tracked?.override).runtime;
      const batchPending = !!tracked && store.pendingRenameOf(tracked.name) === desiredName;
      const registrationData = tracked && isReleased('signals.placementLocal') && !batchPending
        ? { ...ext.data, Global: tracked.global === true } : ext.data;
      const name = resolveSignalName(node, registrationData, tracked?.override).runtime;
      if (tracked && isReleased('signals.placementLocal')) {
        if (tracked.path !== path) clearSignalScopeChange(tracked.path);
        if (batchPending) clearSignalScopeChange(path);
        else reportSignalScopeChange(path, name, desiredName);
      }
      // plan-590 Rename-/Sync-Vertrag (a): an announced rename of THIS name is
      // a move, not "register new, release old" — value, force pin, listeners
      // and writers stay. The store rename is idempotent, so a coordinator that
      // already moved the name makes this a pure snapshot update. The rest of
      // the branch then sees an unchanged name (only the path may still differ).
      // The store emits the rename itself (`renamed` + registered/removed), so
      // nothing is added to this wave for it.
      if (tracked && tracked.name !== name && tracked.type === ext.type
        && store.pendingRenameOf(tracked.name) === name && renameForSync(store, tracked.name, name)) {
        if (tracked.path === path) {
          // Refresh registry entry, metadata and the snapshot under the new name;
          // `register()` keeps the moved value (the name already exists).
          registerSignal(node, ext.type, registrationData, path, store, registry, tracked.override);
          touched.add(tracked.name);
          touched.add(name);
          return;
        }
        tracked = { ...tracked, name };
      }
      if (tracked && tracked.type === ext.type && tracked.name === name && tracked.path === path) {
        if (ext.type.endsWith('Text')) {
          store.setTextLimit(name, typeof ext.data['MaxLength'] === 'number' ? ext.data['MaxLength'] : 0);
        }
        // Same identity — descriptive fields do
        // not move the catalog, but they do move the reconcile report, so they
        // get their own `metaChanged` entry instead of silence (plan-589).
        if (syncSignalMeta(store, node, name, ext.data, tracked)) change.metaChanged.push(name);
        return;
      }
      // Register the NEW identity first, release the old one after: a pure
      // path move (rename / reparent of an ancestor) then never drops the name,
      // so its value, force pin and subscribers survive the move.
      // The collision check waits for the release: between the two the node
      // owns its name under BOTH paths, which is not a second component.
      registerSignal(node, ext.type, registrationData, path, store, registry, tracked?.override,
        { reportCollision: false });
      store.indexPathSuffixes(path);
      change.registered.push(name);
      if (tracked) release(store, registry, tracked, path, name, change);
      reportSignalCollisionAt(store, node, name, path, true);
      touched.add(name);
      if (tracked) touched.add(tracked.name);
      return;
    }

    if (tracked) {
      release(store, registry, tracked, null, null, change);
      setTrackedSignal(store, node, null);
      touched.add(tracked.name);
    }
  });

  const w = _waves.get(store);
  if (w) {
    w.change.registered.push(...change.registered);
    w.change.released.push(...change.released);
    w.change.removed.push(...change.removed);
    w.change.metaChanged.push(...change.metaChanged);
    w.change.renamed!.push(...change.renamed!);
    for (const name of touched) w.touched.add(name);
  } else {
    reconcileCollisions(store, touched);
    emit(store, change);
  }
  return change;
}

/**
 * Update authored display fields without touching PLC or FMU metadata.
 *
 * @returns true when something actually changed (→ one `metaChanged` entry).
 */
function syncSignalMeta(
  store: SignalStore, node: Object3D, name: string,
  data: Record<string, unknown>, tracked: TrackedSignal,
): boolean {
  const display = signalDisplayFields(data);
  const { comment, originDataType, unit, format } = display;
  if (comment === tracked.comment && originDataType === tracked.originDataType
    && unit === tracked.unit && format === tracked.format) return false;

  updateSignalCommentHint(tracked.path, comment);
  const model = store.modelMeta(name);
  store.setModelMeta(name, { ...model, ...display,
    // Preserve a newer virtual PLC type when an unrelated display field changes.
    originDataType: originDataType === tracked.originDataType ? model?.originDataType : originDataType,
  });
  setTrackedSignal(store, node, { ...tracked, ...display });
  return true;
}

/**
 * The rename half of the plan-590 sync contract. True when the name now lives
 * under `to` (moved here, or already moved by the coordinator). A collision is
 * NOT swallowed into a half state: it is reported and the caller falls back to
 * the ordinary register/release, exactly the behaviour without a rename.
 */
function renameForSync(store: SignalStore, from: string, to: string): boolean {
  try {
    store.renameSignal(from, to);
  } catch (e) {
    console.warn('[signal-editor-sync] announced rename could not be applied:', e);
    return false;
  }
  return store.get(from) === undefined && store.ownerPathCount(from) === 0;
}

function release(
  store: SignalStore, registry: NodeRegistry, old: { type: string; name: string; path: string },
  newPath: string | null, newName: string | null, change: SignalCatalogChange,
): void {
  if (old.path !== newPath) updateSignalCommentHint(old.path);
  if (isReleased('signals.placementLocal') && old.path !== newPath) forgetPlacementSignal(store, old.path);
  const clearTextLimit = () => {
    if (old.type.endsWith('Text') && old.name !== newName
      && !store.registeredPaths(old.name).some(path => !path.startsWith(IFACE_PATH_PREFIX))
      && store.get(old.name) !== undefined) {
      store.setTextLimit(old.name, 0);
    }
  };
  // The NodeRegistry PLC entry of the old path (the subtree unregister already
  // dropped it for a delete; a rename re-keyed it to the new path, where the
  // fresh registerSignal overwrote it — so only a still-present OLD key goes).
  if (old.path !== newPath && registry.getByPath(old.type, old.path) !== null) {
    registry.unregisterComponent(old.type, old.path);
  }
  if (old.path === newPath && old.name === newName) return;
  // Same path, other name: `register()` already moved the path's ownership.
  if (old.path === newPath) {
    clearTextLimit();
    if (store.get(old.name) === undefined) change.removed.push(old.name);
    else change.released.push(old.name);
    return;
  }
  const outcome = store.unregisterPath(old.path, old.name);
  clearTextLimit();
  if (outcome === 'name') change.removed.push(old.name);
  else if (outcome === 'path') change.released.push(old.name);
}
