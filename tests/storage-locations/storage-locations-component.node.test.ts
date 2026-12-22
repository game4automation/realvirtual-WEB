// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { resolve } from 'node:path';
import spec from '../../schema/v1/rv-odt.json';
import { RVStorageLocation, RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { getCapabilities, getRegisteredFactories, getSchemaDefaults } from '../../src/core/engine/rv-component-registry';
import { computeSurvival, referenceBakeTargetOf } from '../../src/core/engine/rv-bake-survival';
import { defineDataFeatures } from '../../src/features/data-features.register';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { eagerGraphPaths } from '../helpers/static-import-graph';

describe('storage component configuration (2475 step 2.1)', () => {
  for (const [type, Component] of [['StorageLocations', RVStorageLocations], ['StorageLocation', RVStorageLocation]] as const) {
    it(`${type} is authorable and uses schema defaults`, () => {
      const node = new Object3D();
      const instance = new Component(node);
      expect(getRegisteredFactories().has(type)).toBe(true);
      expect(getCapabilities(type).authorable).toBe(true);
      expect(getCapabilities(type).claimsNode).toBe(true);
      const defaults = getSchemaDefaults(type);
      for (const [name, value] of Object.entries(defaults)) {
        expect((instance as unknown as Record<string, unknown>)[name]).toEqual(value);
      }
      const properties = spec.$defs[type].properties;
      for (const [name, property] of Object.entries(properties)) {
        if ('default' in property) expect(defaults[name]).toEqual(property.default);
      }
    });
  }

  it('declares grid visibility, physical units, bounds and derived capacity', () => {
    const schema = RVStorageLocations.schema;
    for (const name of ['AislePitch', 'ColumnPitch', 'LevelPitch', 'FirstColumnOffset', 'FirstLevelOffset', 'SideDepth']) {
      expect(schema[name].unit).toBe('mm');
      expect(schema[name].min).toBeDefined();
      expect(schema[name].max).toBeDefined();
      expect((spec.$defs.StorageLocations.properties as Record<string, { visibleWhen?: unknown }>)[name].visibleWhen).toEqual({ field: 'Layout', eq: 'Grid' });
    }
    expect(schema.InitialFill).toMatchObject({ unit: '%', min: 0, max: 100 });
    expect(schema.Capacity.readonly).toBe(true);
    expect(schema.Capacity.default).toBeUndefined();
    expect(schema.FillFromSource).toMatchObject({ type: 'componentRef', refType: 'Source', default: null });
    expect(referenceBakeTargetOf('StorageLocations', 'FillFromSource')).toBe('merge');
    expect(RVStorageLocation.schema.Group).toMatchObject({ min: 0, max: 999, integer: true });
  });

  it('claims the marker and the source reference through the standard bake pipeline', () => {
    const root = new Object3D();
    const marker = new Object3D();
    const source = new Object3D();
    const owner = new Object3D();
    marker.userData.realvirtual = { StorageLocation: {} };
    owner.userData.realvirtual = { StorageLocations: { FillFromSource: { type: 'ComponentReference', path: 'source', componentType: 'realvirtual.Source' } } };
    root.add(marker, source, owner);
    const survival = computeSurvival(root, { getNode: path => path === 'source' ? source : null });
    expect(survival.survives(marker)).toBe(true);
    expect(survival.reasonOf(marker)).toBe('component');
    expect(survival.survives(source)).toBe(true);
  });

  it('declares storage authoring triggers without activating storage at cold start', () => {
    const features = new FeatureLoader(null);
    defineDataFeatures(features);
    expect(features.statuses().filter(feature => feature.id === 'storage')).toMatchObject([{
      id: 'storage', origin: 'core', state: 'declared',
      activation: ['component:StorageLocations', 'component:StorageLocation', 'component:StorageTransfer'],
    }]);
    for (const entry of ['src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(entry));
      expect(graph.filter(path => /storage\.body\.ts|storage-locations\/rv-storage-locations\.ts/.test(path))).toEqual([]);
    }
  });
});

// Part (b): runtime place construction and reset (2475 step 2.2).
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setComponentInstance } from '../../src/core/engine/rv-component-instances';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';

function storageFixture() {
  const node = new Object3D();
  const registry = new NodeRegistry();
  setNodeId(node, 'storage');
  registry.registerNodeId(node, 'rack');
  const events = new EventEmitter<ViewerEvents>();
  const context = { registry, events } as ComponentContext;
  const storage = new RVStorageLocations(node);
  return { node, registry, events, context, storage };
}

describe('storage place model (2475 step 2.2 b)', () => {
  it('builds both sides in two aisles with level as the innermost index', () => {
    const { storage, context } = storageFixture();
    Object.assign(storage, { Aisles: 2, Columns: 3, Levels: 2, Sides: 'Two' });
    storage.init(context);
    expect(storage.placeCount).toBe(24);
    expect(storage.Capacity).toBe(24);
    expect(storage.getLiveState()).toEqual({ Capacity: 24 });
    for (let group = 0; group < 2; group++) {
      const expected: number[] = [];
      for (let side = 0; side < 2; side++) for (let col = 0; col < 3; col++) for (let level = 0; level < 2; level++) {
        const slot = ((group * 2 + side) * 3 + col) * 2 + level;
        expect(storage.groupOf(slot)).toBe(group);
        expected.push(slot);
      }
      expect(storage.slotsOfGroup(group)).toEqual(expected);
    }
    expect(storage.model.stock()).toBe(0);
    expect(storage.groupOf(-1)).toBeUndefined();
    expect(storage.groupOf(24)).toBeUndefined();
    storage.dispose();
  });

  it('keeps edits pending until simulation reset, with strategies readable immediately', () => {
    const { storage, context, events } = storageFixture();
    Object.assign(storage, { Columns: 1, Levels: 1, Sides: 'One' });
    storage.init(context);
    const model = storage.model;
    expect(model.occupy(0, { id: 1, gen: 1 })).toBeNull();
    storage.Columns = 3;
    storage.StorageStrategy = 'Random';
    storage.RetrievalStrategy = 'Random';
    storage.init(context);
    expect(storage.StorageStrategy).toBe('Random');
    expect(storage.RetrievalStrategy).toBe('Random');
    expect(storage.model).toBe(model);
    expect(storage.Capacity).toBe(1);
    events.emit('simulation-reset');
    expect(storage.Capacity).toBe(3);
    expect(storage.model.stock()).toBe(0);
    storage.dispose();
    events.emit('simulation-reset');
    expect(storage.placeCount).toBe(0);
  });

  it('sorts enabled descendant markers by group then relative address within the document', () => {
    const { storage, node, registry, context, events } = storageFixture();
    const marker = (parent: Object3D, id: string, group: number, enabled = true, occurrence = 'rack') => {
      const child = new Object3D();
      child.name = 'same display name';
      setNodeId(child, id);
      parent.add(child);
      registry.registerNodeId(child, occurrence);
      const component = new RVStorageLocation(child);
      component.Group = group;
      component.Enabled = enabled;
      setComponentInstance(child, component);
      return child;
    };
    marker(node, 'z', 1);
    const branch = new Object3D(); node.add(branch);
    marker(branch, 'b', 0);
    marker(node, 'a', 0);
    marker(node, 'disabled', 0, false);
    const placement = new Object3D();
    setNodeId(placement, 'foreign-placement');
    placement.userData._layoutId = 'foreign';
    node.add(placement);
    registry.registerNodeId(placement, 'rack');
    marker(placement, 'foreign', 0, true, 'rack/foreign-placement');
    storage.Layout = 'Nodes';
    storage.init(context);
    const places = () => (storage as unknown as { places: { address: string; group: number }[] }).places;
    expect(places()).toEqual([{ address: '#a', group: 0 }, { address: '#b', group: 0 }, { address: '#z', group: 1 }]);
    expect(storage.Capacity).toBe(3);
    marker(node, 'new', 2);
    expect(storage.Capacity).toBe(3);
    events.emit('simulation-reset');
    expect(storage.Capacity).toBe(4);
    expect(storage.slotsOfGroup(2)).toEqual([3]);
    storage.dispose();
  });

  it('keeps occupancy and derived capacity out of serialized document extras', () => {
    const { storage, node, context } = storageFixture();
    node.userData.realvirtual.StorageLocations = { Columns: 2, Levels: 1, Sides: 'One' };
    Object.assign(storage, node.userData.realvirtual.StorageLocations);
    const before = JSON.stringify(node.userData);
    storage.init(context);
    storage.model.occupy(0, { id: 123, gen: 1 });
    storage.model.reserve(1, 'job');
    expect(JSON.stringify(node.userData)).toBe(before);
    const saved = JSON.parse(JSON.stringify(node.userData));
    const loaded = new RVStorageLocations(new Object3D());
    Object.assign(loaded, saved.realvirtual.StorageLocations);
    loaded.init(context);
    expect(loaded.Capacity).toBe(2);
    expect(loaded.model.stock()).toBe(0);
    expect(loaded.model.describe(1)).toMatchObject({ reservation: 0, mu: null });
    storage.dispose(); loaded.dispose();
  });
});
