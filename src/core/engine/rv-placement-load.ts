// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Load accounting alongside the instancer's existing deferred recipes. */
import type { Object3D } from 'three';
import { assetReferenceIdentityKey, getAssetReference } from './rv-asset-reference';
import type { DeferredPlacementEntry, DeferredPlacementHooks, PlacementInstancer } from './rv-placement-instancer';
import type { PlacementSwitchLifecycle } from './rv-placement-switch';

export interface PlacementLoadRecord {
  referenceKey: string;
  baseEnabled: boolean;
  hooks?: DeferredPlacementHooks;
  counted: boolean;
  built: boolean;
  budget?: { tally: { placements: number; vertices: number }; placement: boolean; vertices: number };
}

export class PlacementLoad {
  runtime?: PlacementSwitchLifecycle;
  _enabledAssignments: ReadonlyMap<string, boolean | undefined> | null = null;
  _data = new WeakMap<Object3D, PlacementLoadRecord>();
  constructor(readonly owner: PlacementInstancer) {}

  /**
   * Effective switch of this occurrence. _applyOverrides has already applied
   * base -> inner -> outer through applyOverrideLayers before nested discovery;
   * the transaction target is the final layer, without changing those base values.
   * Each enclosing reference must also be on. Embedded provenance has no switch.
   */
  enabledOf(entry: Pick<DeferredPlacementEntry, 'node' | 'occurrence'>, checkBlocked = false): boolean {
    let occurrence = entry.occurrence;
    for (let node: Object3D | null = entry.node; node; node = node.parent) {
      // Admission also checks in-flight teardown in this same ancestry walk.
      // Target-state queries must ignore it so a newer enable can supersede OFF.
      if (checkBlocked && this.runtime?.blocked.has(node)) return false;
      const ref = getAssetReference(node);
      // Live planner roots have no AssetReference until save. Both live instances
      // and remembered deferred entries still own a link in the occurrence chain.
      const known = node === entry.node || this.owner._deferredEntries.get(node)?.occurrence === occurrence || this.owner._instanceByOcc.get(occurrence)?.root === node;
      if (ref?.embedded === true || (!ref && !known)) continue;
      const baseEnabled = this._data.get(node)?.baseEnabled ?? (ref?.enabled !== false);
      const enabled = this._enabledAssignments?.get(occurrence) ?? baseEnabled;
      if (!enabled) return false;
      const slash = occurrence.lastIndexOf('/');
      occurrence = slash < 0 ? '' : occurrence.slice(0, slash);
    }
    return true;
  }

  remember(entry: DeferredPlacementEntry, hooks?: DeferredPlacementHooks): PlacementLoadRecord {
    this.owner._deferredEntries.set(entry.node, entry);
    let record = this._data.get(entry.node);
    const referenceKey = assetReferenceIdentityKey(entry.node.userData.realvirtual?.AssetReference);
    if (!record) {
      record = { referenceKey, baseEnabled: getAssetReference(entry.node)?.enabled !== false, counted: false, built: false };
      this._data.set(entry.node, record);
    } else if (record.referenceKey !== referenceKey) {
      record.referenceKey = referenceKey;
      record.baseEnabled = getAssetReference(entry.node)?.enabled !== false;
    }
    if (hooks !== undefined) record.hooks = hooks;
    this.runtime?.remember(entry, record);
    return record;
  }

  /** Accounting and callers holding an old entry must not undo rediscovery. */
  record(entry: DeferredPlacementEntry): PlacementLoadRecord {
    return this._data.get(entry.node) ?? this.remember(entry);
  }
  /** Only the awaited base-edit transaction may adopt a stored switch at runtime. */
  refreshBase(node: Object3D): void {
    const record = this._data.get(node);
    if (record) record.baseEnabled = getAssetReference(node)?.enabled !== false;
  }
  queued(entry: DeferredPlacementEntry): void { this.record(entry).counted = true; }
  built(entry: DeferredPlacementEntry): void { this.record(entry).built = true; }
  unseated(entry: DeferredPlacementEntry): void {
    const record = this.record(entry); record.built = false; record.counted = true;
  }
  uncount(entry: DeferredPlacementEntry): void { this.uncountRecord(this.record(entry)); }
  uncountRecord(record: PlacementLoadRecord): void {
    if (record.counted) { this.owner._total--; this.owner._materialized -= Number(record.built); }
    record.counted = record.built = false;
    if (record.budget) {
      record.budget.tally.placements -= Number(record.budget.placement);
      record.budget.tally.vertices -= record.budget.vertices;
      delete record.budget;
    }
  }

  hasReservation(entry: DeferredPlacementEntry): boolean { return this.record(entry).budget?.placement === true; }
  reservePlacement(entry: DeferredPlacementEntry, tally: { placements: number; vertices: number }): void {
    const record = this.record(entry);
    if (record.budget?.placement) return;
    record.budget = { tally, placement: true, vertices: 0 }; tally.placements++;
  }
  reserveVertices(entry: DeferredPlacementEntry, tally: { placements: number; vertices: number }, vertices: number): void {
    const record = this.record(entry), previous = record.budget?.vertices ?? 0;
    record.budget ??= { tally, placement: false, vertices: 0 };
    record.budget.vertices = vertices; tally.vertices += vertices - previous;
  }
  reservedVertices(entry: DeferredPlacementEntry): number { return this.record(entry).budget?.vertices ?? 0; }

  clear(): void { this.runtime?.clear(); this._data = new WeakMap(); }
}
