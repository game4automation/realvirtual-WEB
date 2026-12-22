// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVComponent, ComponentContext, ComponentSchema } from '../engine/rv-component-registry';
import { loadSchemaFromSpec, registerComponent } from '../engine/rv-component-registry';
import { getComponentInstances, removeComponentInstance } from '../engine/rv-component-instances';
import { relativeAddress } from '../engine/rv-reference-writer';
import { gridCapacity, gridCoordinate, type StorageGridConfig } from './rv-storage-grid';
import { RVStorageModel } from './rv-storage-model';
import { poseOf, worldOf } from './rv-storage-frame';

/** Configuration shells. The registry applies authored properties from the schema. */
class StorageConfiguration implements RVComponent {
  isOwner = true;
  constructor(readonly node: Object3D, schema: ComponentSchema) {
    for (const [name, field] of Object.entries(schema)) {
      if (field.default !== undefined) Object.assign(this, { [name]: structuredClone(field.default) });
    }
  }
  init(_context: ComponentContext): void {}
}

export class RVStorageLocations extends StorageConfiguration {
  static readonly schema = loadSchemaFromSpec('StorageLocations');
  declare Layout: 'Grid' | 'Nodes';
  declare Aisles: number;
  declare Columns: number;
  declare Levels: number;
  declare Sides: 'One' | 'Two';
  declare AislePitch: number;
  declare ColumnPitch: number;
  declare LevelPitch: number;
  declare FirstColumnOffset: number;
  declare FirstLevelOffset: number;
  declare SideDepth: number;
  declare StorageStrategy: 'NearestFree' | 'Random';
  declare RetrievalStrategy: 'Fifo' | 'Random';
  declare InitialFill: number;
  private context?: ComponentContext;
  private unsubscribe?: () => void;
  private groups: readonly number[] = [];
  protected places: readonly { address: string; group: number }[] = [];
  private occupancy?: RVStorageModel;
  private grid?: StorageGridConfig;
  /** Active configuration, captured on reset; transforms are always read live. */
  get frameGrid(): Readonly<StorageGridConfig> | undefined { return this.grid; }
  resolvePlaceNode(slot: number): Object3D | null {
    const place = this.places[slot];
    if (!place || !this.context) return null;
    const result = this.context.registry.resolveRef(this.node, { address: place.address });
    return result.status === 'resolved' ? result.node : null;
  }
  poseOf(slot: number, ref: Object3D): { x: number; y: number; z: number } | null {
    return poseOf(this, slot, ref);
  }
  worldOf(slot: number): ReturnType<typeof worldOf> { return worldOf(this, slot); }
  get placeCount(): number { return this.groups.length; }
  get Capacity(): number { return this.placeCount; }
  getLiveState(): Record<string, unknown> { return { Capacity: this.Capacity }; }
  get model(): RVStorageModel {
    if (!this.occupancy) throw new Error('StorageLocationsNotInitialized');
    return this.occupancy;
  }
  groupOf(slot: number): number | undefined {
    return Number.isInteger(slot) && slot >= 0 ? this.groups[slot] : undefined;
  }
  slotsOfGroup(group: number): readonly number[] {
    return this.groups.flatMap((g, slot) => g === group ? [slot] : []);
  }
  constructor(node: Object3D) { super(node, RVStorageLocations.schema); }
  init(context: ComponentContext): void {
    if (this.context) return;
    this.context = context;
    this.reset();
    this.unsubscribe = context.events?.on('simulation-reset', () => this.reset());
  }
  /** Configuration edits take effect on reset; strategies are read live by callers. */
  reset(): void {
    if (!this.context) return;
    let groups: number[];
    let activeGrid: StorageGridConfig | undefined;
    let places: { address: string; group: number }[] = [];
    if (this.Layout === 'Grid') {
      const grid: StorageGridConfig = {
        aisles: this.Aisles, columns: this.Columns, levels: this.Levels,
        sides: this.Sides === 'One' ? 1 : 2, aislePitch: this.AislePitch,
        columnPitch: this.ColumnPitch, levelPitch: this.LevelPitch,
        firstColumnOffset: this.FirstColumnOffset, firstLevelOffset: this.FirstLevelOffset,
        sideDepth: this.SideDepth,
      };
      const count = gridCapacity(grid);
      if (typeof count !== 'number') throw new Error(count);
      activeGrid = grid;
      groups = Array.from({ length: count }, (_, slot) => {
        const coordinate = gridCoordinate(grid, slot);
        if (typeof coordinate === 'string') throw new Error(coordinate);
        return coordinate.group;
      });
    } else {
      const registry = this.context.registry;
      const document = registry.docOccurrenceOf(this.node);
      const visit = (node: Object3D): void => {
        if (registry.docOccurrenceOf(node) !== document) return;
        const marker = getComponentInstances(node).find(c => c instanceof RVStorageLocation);
        if (marker instanceof RVStorageLocation && marker.Enabled) {
          const absolute = registry.getAddressForNode(node);
          const address = document !== null && absolute ? relativeAddress(document, absolute) : null;
          if (!address) throw new Error('StorageLocationMissingAddress');
          places.push({ address, group: marker.Group });
        }
        if (!registry.isReferenceNode(node)) node.children.forEach(visit);
      };
      this.node.children.forEach(visit);
      places.sort((a, b) => a.group - b.group || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
      groups = places.map(p => p.group);
    }
    const model = new RVStorageModel({ groups }, groups.map(() => 0));
    if (this.occupancy) model.state.reservationEpoch = this.occupancy.state.reservationEpoch + 1;
    this.groups = groups;
    this.grid = activeGrid;
    this.places = places;
    this.occupancy = model;
  }
  dispose(): void {
    removeComponentInstance(this.node, this);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.context = undefined;
    this.occupancy = undefined;
    this.groups = [];
    this.grid = undefined;
    this.places = [];
  }
}

export class RVStorageLocation extends StorageConfiguration {
  static readonly schema = loadSchemaFromSpec('StorageLocation');
  declare Group: number;
  declare Enabled: boolean;
  constructor(node: Object3D) { super(node, RVStorageLocation.schema); }
}

// Literal registrations: the inspector inventory discovers schemas statically.
registerComponent({
  type: 'StorageLocations', schema: RVStorageLocations.schema,
  capabilities: { authorable: true, claimsNode: true, pick: 'none', ui: { category: 'material-flow', badge: '#66bb6a' } },
  create: node => new RVStorageLocations(node),
});
registerComponent({
  type: 'StorageLocation', schema: RVStorageLocation.schema,
  capabilities: { authorable: true, claimsNode: true, pick: 'none', ui: { category: 'material-flow', badge: '#66bb6a' } },
  create: node => new RVStorageLocation(node),
});
