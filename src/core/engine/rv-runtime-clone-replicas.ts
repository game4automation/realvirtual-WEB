// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-runtime-clone-replicas.ts — components that travel to RUNTIME CLONES
 * (plan-2325 Phase 2): the eager core (replica notes, template registry,
 * replica bookkeeping). A component type DECLARES `runtimeClone: 'replicate'`
 * (contract-bake-picking rule 6); building, refreshing and syncing its replicas
 * lives in the lazily loaded `rv-runtime-clone-replicas-build.ts`, whose header
 * documents the whole mechanism. While the builder loads, nothing is built;
 * on its arrival every owner registered meanwhile rebuilds the replicas of its
 * live clones ({@link whenRuntimeReplicasReady}) — init work, so before any tick.
 */

import type { Object3D } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import { getCapabilities, getComponentInstances } from './rv-component-registry';
import type { RVMovingUnit } from './rv-mu';
import { trackInitWork } from './rv-init-work';

/** `userData` key of the plain-data replica note a clone strip leaves behind. */
export const RV_CLONE_REPLICAS_KEY = '_rvCloneReplicas';

/** One declared component of a clone node, as the strip saw it. */
export interface CloneReplicaNote {
  /** Extras key (`TransportStopper`, `TransportStopper_1`, …). */
  readonly type: string;
  /** JSON copy of the component's extras block. */
  readonly fields: Record<string, unknown>;
}

/** What a replica learns about itself before its `init` (optional hook). */
export interface RuntimeReplicaInfo {
  /** The MU the clone IS (Source clone path), else null (chain element). */
  readonly carrier: RVMovingUnit | null;
  /** The component on the template node this replica copies. */
  readonly template: object;
}

/** Optional hooks a replicating component implements. */
export interface RuntimeReplicaAware {
  /** Owner switch: the instance sits on a clone TEMPLATE and must stay inert. */
  setRuntimeTemplate?(inert: boolean): void;
  /** Called on a fresh replica before `init`. */
  onRuntimeReplica?(info: RuntimeReplicaInfo): void;
}

/** A cloning owner (Chain, Source) that can rebuild the replicas of its live clones. */
export interface RuntimeTemplateOwner {
  rebuildRuntimeReplicas(): void;
}

/** Handle of the replicas of ONE clone; idempotent `dispose`. */
export interface ReplicaHandle {
  readonly instances: readonly RVComponent[];
  dispose(): void;
}

/** Base type of an extras key (`_N` dedup suffix stripped). */
export function baseTypeOf(key: string): string {
  return key.replace(/_\d+$/, '');
}

/** Does the component type under extras key `key` declare `runtimeClone: 'replicate'`? */
export function replicatesOnRuntimeClone(key: string): boolean {
  return getCapabilities(key).runtimeClone === 'replicate'
    || getCapabilities(baseTypeOf(key)).runtimeClone === 'replicate';
}

/**
 * The replica note of one rv extras block, or null when no component of it
 * declares replication. Called by the clone strip before it deletes the extras.
 */
export function replicaNotesOf(rv: Record<string, unknown> | null | undefined): CloneReplicaNote[] | null {
  if (!rv || typeof rv !== 'object') return null;
  let notes: CloneReplicaNote[] | null = null;
  for (const key of Object.keys(rv)) {
    const cfg = rv[key];
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    if (!replicatesOnRuntimeClone(key)) continue;
    (notes ??= []).push({ type: key, fields: JSON.parse(JSON.stringify(cfg)) as Record<string, unknown> });
  }
  return notes;
}

/** Does any node of the template subtree carry a component that replicates? (Source: force the clone path.) */
export function templateReplicates(root: Object3D): boolean {
  let found = false;
  root.traverse((node) => {
    if (found) return;
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv) return;
    for (const key of Object.keys(rv)) {
      if (rv[key] && replicatesOnRuntimeClone(key)) { found = true; return; }
    }
  });
  return found;
}

// ─── Lazy builder ──────────────────────────────────────────────────

type ReplicaBuilder = typeof import('./rv-runtime-clone-replicas-build');
let _builder: ReplicaBuilder | null = null;
let _builderLoading: Promise<void> | null = null;
/** Owners registered with a replicating template before the builder arrived. */
const _pendingOwners = new Set<RuntimeTemplateOwner>();

/** True once the replica builder arrived (diagnostics, tests). */
export function isRuntimeReplicaBuilderLoaded(): boolean {
  return _builder !== null;
}

/** Load the replica builder (idempotent); on arrival the pending owners rebuild. */
export function whenRuntimeReplicasReady(): Promise<void> {
  return _builderLoading ??= import('./rv-runtime-clone-replicas-build').then((m) => {
    _builder = m;
    const owners = [..._pendingOwners];
    _pendingOwners.clear();
    for (const owner of owners) {
      try { owner.rebuildRuntimeReplicas(); } catch (e) {
        console.warn('[runtime-clone] rebuilding the replicas failed:', e);
      }
    }
  }, (e) => {
    _builderLoading = null;
    console.warn('[runtime-clone] loading the replica builder failed:', e);
  });
}

/** Queue `owner` for the rebuild on arrival; the load (+ rebuild) is init work (`rv-init-work.ts`). */
function deferToBuilder(owner: RuntimeTemplateOwner): void {
  _pendingOwners.add(owner);
  trackInitWork(whenRuntimeReplicasReady());
}

// ─── Template registry ─────────────────────────────────────────────

const _templateOwners = new WeakMap<Object3D, Set<RuntimeTemplateOwner>>();

/**
 * Declare `root` a runtime-clone template of `owner`: every replicating
 * component in its subtree goes inert now, and one constructed there later
 * (editor add / undo) goes inert in its own init ({@link isRuntimeTemplateNode}).
 */
export function registerRuntimeTemplate(root: Object3D, owner: RuntimeTemplateOwner): void {
  let owners = _templateOwners.get(root);
  if (!owners) _templateOwners.set(root, owners = new Set());
  owners.add(owner);
  root.traverse((node) => {
    for (const inst of getComponentInstances(node)) {
      if (!_replicas.has(inst)) (inst as RuntimeReplicaAware).setRuntimeTemplate?.(true);
    }
  });
  if (!_builder && templateReplicates(root)) deferToBuilder(owner);
}

/** Withdraw `owner`. The template components STAY inert (see the owner's dispose). */
export function unregisterRuntimeTemplate(root: Object3D, owner: RuntimeTemplateOwner): void {
  const owners = _templateOwners.get(root);
  if (!owners) return;
  owners.delete(owner);
  if (owners.size === 0) _templateOwners.delete(root);
  _pendingOwners.delete(owner);
}

/** Is `node` (or one of its ancestors) a registered runtime-clone template? */
export function isRuntimeTemplateNode(node: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (_templateOwners.has(n)) return true;
  }
  return false;
}

/**
 * A replicating component was constructed on, or removed from, `node` (editor
 * add / remove / undo / redo). Every owner of an enclosing template rebuilds the
 * replicas of its live clones. No-op outside a template; never called by a replica.
 */
export function notifyReplicatingComponentChanged(node: Object3D): void {
  for (let n: Object3D | null = node; n; n = n.parent) {
    const owners = _templateOwners.get(n);
    if (!owners) continue;
    for (const owner of [...owners]) {
      if (!_builder) { deferToBuilder(owner); continue; }
      try { owner.rebuildRuntimeReplicas(); } catch (e) {
        console.warn('[runtime-clone] rebuilding the replicas failed:', e);
      }
    }
  }
}

// ─── Replicas ──────────────────────────────────────────────────────

/** Replica instances (their `init` / `dispose` must not notify the template owner). */
const _replicas = new WeakSet<object>();
/** Template instance → its live replicas (+ the schema both share). */
const _links = new WeakMap<object, { schema: ComponentSchema; replicas: Set<object> }>();

/** Is `instance` a runtime replica (built by {@link replicateCloneComponents})? */
export function isRuntimeReplica(instance: object): boolean {
  return _replicas.has(instance);
}

/** The replica set and the template → replicas links (shared with the lazy builder). */
export function replicaSet(): WeakSet<object> { return _replicas; }
export function replicaLinks(): WeakMap<object, { schema: ComponentSchema; replicas: Set<object> }> { return _links; }

/**
 * Build the live replicas of `clone` from its replica notes (the clone must be
 * parented already). A note becomes a replica only when the template still
 * carries a live instance of that component (removed = no replica); the
 * replica takes the note's values, then the template instance's live values.
 * Returns null when nothing was replicated — also while the builder is not
 * loaded (the owner requested it on registration and rebuilds on arrival; a
 * template that replicates nothing never loads it).
 */
export function replicateCloneComponents(
  clone: Object3D,
  template: Object3D,
  ctx: ComponentContext,
  carrier: RVMovingUnit | null = null,
): ReplicaHandle | null {
  if (!_builder) return null;
  return _builder.replicateCloneComponents(clone, template, ctx, carrier);
}

/**
 * The rebuild path after an editor add / remove: rewrite the replica notes of
 * `clone` from the CURRENT components of `template`, then build its replicas.
 */
export function rebuildCloneReplicas(
  clone: Object3D,
  template: Object3D,
  ctx: ComponentContext,
  carrier: RVMovingUnit | null = null,
): ReplicaHandle | null {
  if (!_builder) return null;
  _builder.refreshReplicaNotes(template, clone);
  return _builder.replicateCloneComponents(clone, template, ctx, carrier);
}

/**
 * Hand the live field values of a TEMPLATE component to all its replicas and
 * let each re-derive its runtime state (`reapplyConfig`). Called from the
 * component's own `reapplyConfig` — the hook every inspector edit, undo and
 * redo ends in (contract-inspector-editors rule 6). No-op for a replica and
 * while no replica exists (then the builder may not even be loaded).
 */
export function syncRuntimeReplicas(templateInstance: object): void {
  const link = _links.get(templateInstance);
  if (!link || link.replicas.size === 0 || !_builder) return;
  _builder.syncRuntimeReplicas(templateInstance);
}
