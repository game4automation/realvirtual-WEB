// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Awaited placement switching; ordinary document loading never imports this module. */
import type { Object3D } from 'three';
import { clearPlacementPlaceholders } from './rv-missing-reference-placeholder';
import { createPlacementSwitchHost } from './rv-placement-switch-host';
import { nestedRefusal } from './rv-placement-reference-scan';
import { clearDeferredPlacement, getAssetReference, markDeferredPlacement } from './rv-asset-reference';
import { RV_PLACEMENT_DISABLED_KEY } from './rv-authored-keys';
import { PLACEMENT_PENDING_KEY, markPlacementEnabled,
  placementSwitchRefusal, type PlacementEnabled } from './rv-placement-enabled';
import type { PlacementLoadRecord } from './rv-placement-load';
import type { AssetOverrides } from './rv-asset-reference';
import type { DeferredPlacementEntry, DeferredPlacementHooks, NestedRefusalReason } from './rv-placement-instancer';

/**
 * plan-769 Phase 4b (F13): one override an outer placement aims into a nested
 * occurrence, waiting for (or already applied to) that occurrence's instance.
 */
export interface RoutedOverride {
  context?: import('./rv-reference-context').ReferenceResolutionContext;
  /** Occurrence of the placement that STORES the override. */
  sourceOcc: string;
  /** Depth of the file holding the record — the storing placement's depth (outer = smaller = stronger). */
  depth: number;
  /** ONE entry, addressed relative to the TARGET occurrence's asset (`#<id>`, `<c>#<id>`, or a legacy path). */
  overrides: AssetOverrides;
  /** The storing reference node, for the Problems panel: its path, label, asset, the key as it wrote it. */
  source: { nodePath: string; label: string; assetId: string; occurrence: string; key: string; addressing: 'address' | 'path' };
}

export interface Occurrence {
  entry: DeferredPlacementEntry;
  load: PlacementLoadRecord;
}

export interface SwitchHost {
  buildsIdle(): boolean;
  /** plan-2810 A1: the scene's exclusive source expired — a switch-on is refused before any resolver. */
  expired(): boolean;
  waitInit(): Promise<void>;
  hasInstance(node: Object3D): boolean;
  ownsOccurrence(node: Object3D, occurrence: string): boolean;
  reset(entry: DeferredPlacementEntry, enabled: boolean, current: () => boolean): void | Promise<void>;
  build(entry: DeferredPlacementEntry, hooks?: DeferredPlacementHooks): void;
  live(node: Object3D, hooks?: DeferredPlacementHooks): boolean;
  adjust(total: number, materialized: number): void;
  forget(entry: DeferredPlacementEntry): void;
  restore(occurrence: string): void;
  changed(): void;
  reserve(entry: DeferredPlacementEntry): boolean;
  refused(entry: DeferredPlacementEntry, reason: NestedRefusalReason): void;
  keyOf(entry: DeferredPlacementEntry): string;
  parametric(entry: DeferredPlacementEntry): boolean;
  maxParamDepth: number;
  cap(): number;
  total(): number;
  capReached(entry: DeferredPlacementEntry): void;
  routed: Map<string, RoutedOverride[]>;
}

export function mergeRoutes<R extends RoutedOverride>(previous: readonly R[], latest: readonly R[]): R[] {
  const merged = new Map<string, R>();
  for (const route of [...previous, ...latest]) merged.set(JSON.stringify([route.sourceOcc, route.source.key]), route);
  return [...merged.values()];
}

/** Build drains wake switch workers; scene waiters also require the switch queue to drain. */
export class PlacementReadiness {
  private _buildWaiters: Array<() => void> = [];
  private _sceneWaiters: Array<() => void> = [];

  whenBuildsReady(idle: boolean): Promise<void> {
    return idle ? Promise.resolve() : new Promise<void>(resolve => { this._buildWaiters.push(resolve); });
  }

  whenReady(idle: boolean): Promise<void> {
    return idle ? Promise.resolve() : new Promise<void>(resolve => { this._sceneWaiters.push(resolve); });
  }

  notify(buildsIdle: boolean, sceneIdle: boolean): void {
    if (!buildsIdle) return;
    const builds = this._buildWaiters;
    this._buildWaiters = [];
    for (const resolve of builds) resolve();
    if (!sceneIdle) return;
    const scene = this._sceneWaiters;
    this._sceneWaiters = [];
    for (const resolve of scene) resolve();
  }

  /** Document changes resolve the old generation's waiters, including switch-worker drains. */
  abort(): void { this.notify(true, true); }
}


/**
 * Occurrence switching owns no document values, build recipe or disposal recipe.
 * Calls are serialised across the tree. A disable blocks old builds immediately;
 * the worker drains their init work before the atomic, synchronous teardown.
 * Superseded requests resolve without applying an obsolete state. An enable
 * arriving during that drain retries through the ordinary deferred build path.
 * A document clear invalidates both queued requests and their continuations.
 */
  /**
   * Install the complete transaction target (including reset values), or the
   * last successful assignment outside a transaction. Default null means no
   * variant layer. Phase 3 owns commit/rollback and supplies this context; no
   * variant store is read here and no assignment is written into extras.
   * A reference occurrence is `p/b`, not its bare NodeId `b` or address `p#b`.
   */
export class PlacementSwitchLifecycle {
  readonly blocked = new Set<Object3D>();
  private readonly _requests = new Map<Object3D, object>();
  private _active = 0;
  private _tail: Promise<void> = Promise.resolve();

  private readonly _host: SwitchHost;
  private readonly _occurrences = new Map<string, Occurrence>();
  constructor(private readonly _state: PlacementEnabled) {
    this._host = createPlacementSwitchHost(_state.owner);
    for (const entry of _state.owner.placementEntries()) this.remember(entry, _state.record(entry));
  }
  remember(entry: DeferredPlacementEntry, load: PlacementLoadRecord): Occurrence {
    let state = this._occurrences.get(entry.occurrence);
    if (!state || state.entry.node !== entry.node) {
      state = { entry, load };
      this._occurrences.set(entry.occurrence, state);
    } else {
      // A source retry/rediscovery keeps the loaded switch even after a stored
      // enabled-only edit. A real reference replacement gets its own load value.
      // The load record retains that value before this lazy lifecycle exists too.
      // Rediscovery can replace a socket's reference without replacing its node
      // or occurrence. Keep the latest recipe, but retain its separate accounting.
      state.entry = entry;
      state.load = load;
    }
    return state;
  }

  get switching(): boolean { return this._active > 0; }
  private readonly _readiness = new PlacementReadiness();
  private _wait(): Promise<void> { return this._readiness.whenBuildsReady(this._host.buildsIdle()); }
  notifyBuildsReady(): void { this._readiness.notify(this._host.buildsIdle(), false); }
  discard(node: Object3D): void {
    this._requests.delete(node); this.blocked.delete(node);
    for (const [key, state] of this._occurrences) if (state.entry.node === node) this._occurrences.delete(key);
  }
  clear(): void {
    this._readiness.abort();
    this._active = 0;
    this._requests.clear();
    this._occurrences.clear();
    this.blocked.clear();
    this._tail = Promise.resolve();
  }

  request(entry: DeferredPlacementEntry, enabled: boolean, hooks?: DeferredPlacementHooks): Promise<readonly Object3D[]> {
    const refusal = placementSwitchRefusal(entry.node);
    if (refusal) return Promise.reject(new Error(refusal));
    if (enabled && this._host.expired()) return Promise.reject(new Error('The opened document changed.'));
    // Removed occurrences cannot resurrect a cached recipe. Live reference-free
    // planner roots are legitimate; their instance owns the occurrence instead.
    const remembered = this._occurrences.get(entry.occurrence);
    const state = remembered?.entry.node === entry.node ? remembered
      : this._host.ownsOccurrence(entry.node, entry.occurrence) ? this.remember(entry, this._state.remember(entry, hooks)) : null;
    if (!state) return Promise.resolve([]);
    // Only the explicit lifecycle seam may adopt a changed base switch at runtime.
    // A transaction's explicit undefined removes its layer; an earlier variant
    // write is not a new base. Freshly discovered nodes retain base + overrides.
    if (this._state._enabledAssignments === null) {
      state.load.baseEnabled = getAssetReference(state.entry.node)?.enabled !== false;
    }
    if (this._state.enabledOf(state.entry) !== enabled) return Promise.resolve([]);
    if (!enabled && !state.load.counted && !this._host.hasInstance(entry.node)
      && entry.node.userData[RV_PLACEMENT_DISABLED_KEY] === true) return Promise.resolve([]);
    if (hooks !== undefined) state.load.hooks = hooks;
    entry = state.entry;
    entry.label = entry.node.name;
    const epoch = this._state._epoch;
    const token = {};
    this._requests.set(entry.node, token);
    if (!enabled) this.blocked.add(entry.node);
    this._active++;
    this._host.changed();
    const current = (): boolean => epoch === this._state._epoch && this._requests.get(entry.node) === token
      && this._occurrences.get(entry.occurrence) === state;
    const recreated: Object3D[] = [];
    const work = this._tail.then(async () => {
      if (!current()) return;
      await this._wait();
      if (!current() || !this._host.live(entry.node, state.load.hooks)) return;
      this.blocked.delete(entry.node);
      if (this._state.enabledOf(entry) !== enabled) return;
      if (enabled) {
        markPlacementEnabled(entry.node, true);
        if (this._host.hasInstance(entry.node)) return;
        this._state.uncountRecord(state.load);
        this._host.forget(entry);
        clearPlacementPlaceholders(entry.node);
        this._host.restore(entry.occurrence);
        if (entry.nestedOf !== undefined) {
          const reason = nestedRefusal(entry, this._host.keyOf(entry), this._host.maxParamDepth, this._host.parametric(entry));
          if (reason) { this._host.refused(entry, reason); return; }
          if (this._host.total() >= this._host.cap()) {
            this._state.owner._flushRouted(entry.occurrence, 'placement-cap');
            this._host.capReached(entry);
            return;
          }
        }
        if (!this._host.reserve(entry)) { this._host.refused(entry, 'parametric-budget'); return; }
        markPlacementEnabled(entry.node, true);
        markDeferredPlacement(entry.node, entry.occurrence);
        await this._host.reset(entry, true, current);
        if (!current()) return;
        recreated.push(entry.node);
        this._host.build(entry, state.load.hooks);
        await this._wait();
      } else {
        markPlacementEnabled(entry.node, false);
        this._state.owner._flushRouted(entry.occurrence, 'placement-disabled');
        // Capture before the one teardown detaches nested reference nodes.
        const affected = [...this._occurrences.values()].filter(s => below(s.entry.occurrence, entry.occurrence));
        for (const s of affected) markPlacementEnabled(s.entry.node, false);
        await this._host.reset(entry, false, current);
        if (!current()) return;
        recreated.push(entry.node);
        if (epoch !== this._state._epoch) return;
        clearPlacementPlaceholders(entry.node);
        for (const s of affected) {
          this._state.uncountRecord(s.load);
          this._host.forget(s.entry);
          clearDeferredPlacement(s.entry.node);
          delete s.entry.node.userData[PLACEMENT_PENDING_KEY];
          markPlacementEnabled(s.entry.node, false);
          if (s !== state) {
            this._occurrences.delete(s.entry.occurrence);
            this.blocked.delete(s.entry.node);
          }
        }
        // release() clears the instancer's old deferred subtree. The disabled
        // reference itself remains the document's recipe for the next enable.
        this._state.remember(entry, state.load.hooks);
        await this._host.waitInit();
      }
    }).finally(() => {
      if (epoch !== this._state._epoch) return;
      if (this._requests.get(entry.node) === token) {
        this._requests.delete(entry.node);
        this.blocked.delete(entry.node);
      }
      this._active--;
      this._host.changed();
    });
    this._tail = work.catch(() => undefined);
    return work.then(() => epoch === this._state._epoch ? recreated : []);
  }

}

export function below(occurrence: string, parent: string): boolean {
  return occurrence === parent || occurrence.startsWith(parent + '/');
}

