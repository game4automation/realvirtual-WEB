// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { resolve } from 'node:path';
import spec from '../../schema/v1/rv-odt.json';
import {
  applySchema, getCapabilities, getSchemaDefaults, getSignalSlotFields,
  getTypesWithCapability, type ComponentContext,
} from '../../src/core/engine/rv-component-registry';
import { computeSurvival, REFERENCE_BAKE_TARGETS } from '../../src/core/engine/rv-bake-survival';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setComponentInstance } from '../../src/core/engine/rv-component-instances';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { getProblems } from '../../src/core/hmi/problems-store';
import { resolveTransferStorage, transferGroup } from '../../src/core/storage-locations/transfer/storage-transfer-booking';
import { getMaterialFlow } from '../../src/core/material-flow/registry';
import { sceneNodeMaterialFlows } from '../../src/core/material-flow/scene-flow-discovery';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import type { RVViewer } from '../../src/core/rv-viewer';
import { defineDataFeatures } from '../../src/features/data-features.register';
import { eagerGraphPaths } from '../helpers/static-import-graph';

let transfer: MaterialFlowDefinition;
let Locations: typeof import('../../src/core/storage-locations/rv-storage-locations').RVStorageLocations;
let Location: typeof import('../../src/core/storage-locations/rv-storage-locations').RVStorageLocation;

it('preserves the original literal StorageTransfer bake rows in order (bake-picking 5)', () => {
  expect(REFERENCE_BAKE_TARGETS.filter(row => row.component === 'StorageTransfer')).toEqual([
    { component: 'StorageTransfer', field: 'Storage', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'InfeedSensor', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'OutfeedSensor', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalStoreRequest', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalRetrieveRequest', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalTakeRequest', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalDropRequest', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalStoreSlot', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalRetrieveSlot', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalStoreReservation', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalRetrieveReservation', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalInfeedOccupied', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalOutfeedFree', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalStoreAck', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalRetrieveAck', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalTakeAck', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalDropAck', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalStock', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalFault', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalInfeedMu', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'SignalCarryMu', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'DriveTravel', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'DriveLift', kind: 'ref', bakeTarget: 'merge' },
    { component: 'StorageTransfer', field: 'DriveFork', kind: 'ref', bakeTarget: 'merge' },
  ]);
});

beforeAll(async () => {
  // Exercise the actual feature body, without importing StorageTransfer directly.
  const features = new FeatureLoader({ getPlugin: () => undefined, use: vi.fn() } as unknown as RVViewer);
  defineDataFeatures(features);
  await features.ensure('storage', 'component:StorageTransfer');
  expect(features.isActive('storage')).toBe(true);
  transfer = getMaterialFlow('StorageTransfer')!;
  const storage = await import('../../src/core/storage-locations/rv-storage-locations');
  Locations = storage.RVStorageLocations;
  Location = storage.RVStorageLocation;
});

function fixture() {
  const scene = new Object3D();
  const rack = new Object3D();
  const node = new Object3D();
  scene.add(rack, node);
  const registry = new NodeRegistry();
  for (const [object, id] of [[rack, 'rack'], [node, 'transfer']] as const) {
    object.name = 'same display name';
    setNodeId(object, id);
    registry.registerNodeId(object, 'document');
  }
  const storage = new Locations(rack);
  setComponentInstance(rack, storage);
  Object.assign(storage, { Aisles: 2, Columns: 3, Levels: 2, Sides: 'Two' });
  const context = { registry } as ComponentContext;
  storage.init(context);
  node.userData.realvirtual.StorageTransfer = {
    ...getSchemaDefaults('StorageTransfer'), Storage: { address: '#rack' }, Group: 1, Mode: 'External',
  };
  const host = {
    registry, signalStore: new SignalStore(), drives: [], on: () => () => {},
    contextMenu: new ContextMenuStore(), getPlugin: () => undefined,
  };
  return { scene, rack, node, registry, storage, context, host };
}

describe('StorageTransfer schema and lazy DES registration (2475 step 3.1 / 9.9 a)', () => {
  it('is authorable and creates configuration from the normative schema defaults', () => {
    expect(transfer).toBeDefined();
    expect(transfer.kind).toBe('storage');
    expect(transfer.authorable).toBe(true);
    expect(getCapabilities('StorageTransfer').authorable).toBe(true);
    expect(getTypesWithCapability('authorable')).toContain('StorageTransfer');
    const defaults = getSchemaDefaults('StorageTransfer');
    const created: Record<string, unknown> = {};
    applySchema(created, transfer.schema, defaults);
    expect(created).toEqual(defaults);
    const properties = spec.$defs.StorageTransfer.properties;
    expect(Object.keys(transfer.schema)).toEqual(Object.keys(properties));
    for (const [field, property] of Object.entries(properties)) {
      expect(defaults[field]).toEqual(property.default);
    }
    expect(defaults).toMatchObject({
      Storage: null, Group: 0, Mode: 'Timed', InitialFill: 0, RetrievalInterval: 0,
      TravelSpeed: 3000, LiftSpeed: 1000, TravelAcceleration: 500, LiftAcceleration: 500,
      ForkTime: 8, DoubleCycle: true, MaxPendingRetrievals: 10,
      TravelHome: 0, LiftHome: 0, ForkHome: 0, ForkLift: 50,
    });
    expect(transfer.schema).not.toHaveProperty('FillFromSource');
    expect(transfer.schema).not.toHaveProperty('MirrorFields');
    expect(transfer.signals).toBeUndefined();
    expect(spec.components.StorageTransfer.$ref).toBe('#/$defs/StorageTransfer');
  });

  it('declares physical units and all bounds, including strictly positive speeds and accelerations', () => {
    const schema = transfer.schema;
    expect(schema.Group).toMatchObject({ type: 'number', integer: true, min: 0, max: 999 });
    expect(schema.InitialFill).toMatchObject({ unit: '%', min: 0, max: 100 });
    expect(schema.RetrievalInterval).toMatchObject({ unit: 's', min: 0, max: 86400 });
    expect(schema.ForkTime).toMatchObject({ unit: 's', min: 0, max: 600 });
    expect(schema.MaxPendingRetrievals).toMatchObject({ integer: true, min: 0, max: 10000 });
    expect(schema.ForkLift).toMatchObject({ unit: 'mm', min: 0, max: 500 });
    for (const axis of ['Travel', 'Lift']) {
      expect(schema[`${axis}Speed`]).toMatchObject({ unit: 'mm/s', exclusiveMin: 0 });
      expect(schema[`${axis}Acceleration`]).toMatchObject({ unit: 'mm/s²', exclusiveMin: 0 });
    }
    for (const axis of ['Travel', 'Lift', 'Fork']) {
      expect(schema[`${axis}Home`]).toMatchObject({ unit: 'mm', min: -1000000, max: 1000000 });
    }
    for (const [field, refType] of Object.entries({
      Storage: 'StorageLocations', InfeedSensor: 'Sensor', OutfeedSensor: 'Sensor',
      DriveTravel: 'Drive', DriveLift: 'Drive', DriveFork: 'Drive',
    })) expect(schema[field]).toMatchObject({ type: 'componentRef', refType, default: null });
  });

  it('exposes all 18 unbound signal slots with PLC direction and value kind', () => {
    const expected = {
      SignalStoreRequest: 'PLCOutputBool', SignalRetrieveRequest: 'PLCOutputBool',
      SignalTakeRequest: 'PLCOutputBool', SignalDropRequest: 'PLCOutputBool',
      SignalStoreSlot: 'PLCOutputInt', SignalRetrieveSlot: 'PLCOutputInt',
      SignalStoreReservation: 'PLCOutputInt', SignalRetrieveReservation: 'PLCOutputInt',
      SignalInfeedOccupied: 'PLCInputBool', SignalOutfeedFree: 'PLCInputBool',
      SignalStoreAck: 'PLCInputBool', SignalRetrieveAck: 'PLCInputBool',
      SignalTakeAck: 'PLCInputBool', SignalDropAck: 'PLCInputBool',
      SignalStock: 'PLCInputInt', SignalFault: 'PLCInputInt',
      SignalInfeedMu: 'PLCInputInt', SignalCarryMu: 'PLCInputInt',
    };
    const slots = getSignalSlotFields('StorageTransfer');
    expect(slots).toHaveLength(18);
    expect(Object.fromEntries(slots.map(s => [s.field, s.signal]))).toEqual(expected);
    for (const slot of slots) {
      expect(slot.direction).toBe(slot.signal.startsWith('PLCOutput') ? 'plcOutput' : 'plcInput');
      expect(transfer.schema[slot.field]).toMatchObject({ type: 'componentRef', default: null });
    }
    for (const field of ['SignalInfeedMu', 'SignalCarryMu'] as const) {
      expect(spec.$defs.StorageTransfer.properties[field].description).toContain('MU id; -1 = none');
    }
  });

  it('hides signals in Timed and Timed/drive fields in External, keeping stock and interval visible', () => {
    const properties = spec.$defs.StorageTransfer.properties as Record<string, {
      group: string; visibleWhen?: { field: string; eq: string }; signal?: string; description: string;
    }>;
    expect(new Set(Object.values(properties).map(p => p.group))).toEqual(
      new Set(['Storage', 'Operation', 'Signals', 'Timed', 'Drives']),
    );
    for (const [field, property] of Object.entries(properties)) {
      if (property.signal && field !== 'SignalStock') {
        expect(property.visibleWhen).toEqual({ field: 'Mode', eq: 'External' });
      } else if (property.group === 'Timed' || property.group === 'Drives') {
        expect(property.visibleWhen).toEqual({ field: 'Mode', eq: 'Timed' });
      } else expect(property.visibleWhen).toBeUndefined();
      expect(property.description).toMatch(/Takes effect (after reset|immediately)/);
    }
    expect(properties.RetrievalInterval.group).toBe('Operation');
  });

  it('has explicit bake-target rows and preserves every referenced target', () => {
    const root = new Object3D();
    const owner = new Object3D();
    root.add(owner);
    const targets = new Map<string, Object3D>();
    const fields: Record<string, unknown> = {};
    for (const [field, descriptor] of Object.entries(transfer.schema)) {
      if (descriptor.type !== 'componentRef') continue;
      expect(REFERENCE_BAKE_TARGETS).toContainEqual({
        component: 'StorageTransfer', field, kind: 'ref', bakeTarget: 'merge',
      });
      const target = new Object3D();
      root.add(target);
      targets.set(field, target);
      fields[field] = { type: 'ComponentReference', path: field, componentType: descriptor.refType ?? descriptor.signal };
    }
    owner.userData.realvirtual = { StorageTransfer: fields };
    const survival = computeSurvival(root, { getNode: path => targets.get(path) ?? null });
    expect(survival.survives(owner)).toBe(true);
    for (const target of targets.values()) expect(survival.survives(target)).toBe(true);
  });

  it('declares lazy activation and authoring while staying out of every cold-start graph', () => {
    const features = new FeatureLoader(null);
    defineDataFeatures(features);
    expect(features.pendingFeatureForComponentType('StorageTransfer')).toBe('storage');
    expect(features.pendingAuthorableComponentTypes()).toContain('StorageTransfer');
    expect(features.statuses().find(feature => feature.id === 'storage')?.state).toBe('declared');
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts', 'src/core/behaviors.ts']) {
      expect(eagerGraphPaths(resolve(entry)).filter(path =>
        /storage\.body\.ts|behavior-generated-signals\.ts|storage-locations\/.*\.ts$/.test(path),
      )).toEqual([]);
    }
    expect(eagerGraphPaths(resolve('src/features/storage.body.ts')).some(path =>
      path.endsWith('/transfer/StorageTransfer.ts'),
    )).toBe(true);
    expect(eagerGraphPaths(resolve('src/plugins/des/material-flow/index.ts')).some(path =>
      path.endsWith('/transfer/StorageTransfer.ts'),
    )).toBe(false);
  });

  it('reaches DES scene binding through the storage feature and derives capacity at runner start', async () => {
    const { DESRunner } = await import('../../src/plugins/des/des-runner');
    const { bindSceneToRunner } = await import('../../src/plugins/des/des-scene-binding');
    const f = fixture();
    const runner = new DESRunner({ subMode: 'animated' });
    try {
      expect(sceneNodeMaterialFlows(f.node)).toEqual([transfer]);
      expect(bindSceneToRunner(runner, f.scene, f.host)).toBe(1);
      runner.start([], { root: f.scene, host: f.host });
      const instance = runner.liveInstances[0];
      expect(instance.def).toBe(transfer);
      expect(instance.adapter.MaxCapacity).toBe(15); // 2 sides * 3 columns * 2 levels + 3.
      expect(transfer.capacity!(instance.self)).toBe(15);
      instance.self.prop.Group = 99;
      expect(transfer.capacity!(instance.self)).toBe(3);
      f.node.userData.realvirtual.StorageTransfer.Storage = { address: '#missing' };
      expect(() => resolveTransferStorage(instance.self)).toThrow('StorageTransferStorageUnresolved');
      expect(transfer.capacity!(instance.self)).toBe(1);
      expect(getProblems().some(p => p.detail.includes('StorageTransferStorageUnresolved'))).toBe(true);
      f.node.userData.realvirtual.StorageTransfer.Storage = { path: 'same display name' };
      expect(() => resolveTransferStorage(instance.self)).toThrow('StorageTransferStorageAddressRequired');
      expect(transfer.capacity!(instance.self)).toBe(1);
      expect(getProblems().some(p => p.detail.includes('StorageTransferStorageAddressRequired'))).toBe(true);
    } finally { runner.dispose(); f.storage.dispose(); }
  });

  it('counts enabled group places and requires a DES runner binding for Timed flow', async () => {
    const { createBindContext } = await import('../../src/core/behavior-runtime');
    const { createSelf } = await import('../../src/core/material-flow/material-flow-self');
    const f = fixture();
    const { ctx, handle } = createBindContext(f.node, f.host, {} as Parameters<typeof createBindContext>[2]);
    const self = createSelf(ctx, transfer, { mode: 'des' });
    self.prop.Group = 1;
    try {
      for (const [id, group, enabled] of [['one', 1, true], ['two', 1, true], ['other', 0, true], ['off', 1, false]] as const) {
        const node = new Object3D(); f.rack.add(node);
        setNodeId(node, id); f.registry.registerNodeId(node, 'document');
        const place = new Location(node);
        place.Group = group; place.Enabled = enabled;
        setComponentInstance(node, place);
      }
      f.storage.Layout = 'Nodes';
      f.storage.reset();
      expect(transfer.capacity!(self)).toBe(5);
      self.prop.Group = -1;
      expect(() => transferGroup(self)).toThrow('StorageTransferInvalidGroup');
      expect(transfer.capacity!(self)).toBe(1);
      expect(getProblems().some(p => p.detail.includes('StorageTransferInvalidGroup'))).toBe(true);
      const mu = { id: 1, prop: {} };
      self.prop.Mode = 'Timed';
      self.prop.Group = 1; transfer.setup!(self);
      expect(transfer.des!.canAccept!(self, mu)).toBe(false);
      expect(transfer.des!.onAccept!(self, mu)).toBe(false);
      expect(getProblems().some(p => /StorageTransferTimed(DESFeature|Binding)Required/.test(p.detail))).toBe(true);
      f.storage.dispose();
      self.prop.Group = 1;
      expect(() => f.storage.model).toThrow('StorageLocationsNotInitialized');
      expect(() => resolveTransferStorage(self)).toThrow('StorageTransferStorageComponentMissing');
      expect(transfer.capacity!(self)).toBe(1);
      // Capacity must retain the setup diagnostic instead of replacing it.
      expect(getProblems().some(p => /StorageTransferTimed(DESFeature|Binding)Required/.test(p.detail))).toBe(true);
    } finally { handle.dispose(); f.storage.dispose(); }
  });
});
