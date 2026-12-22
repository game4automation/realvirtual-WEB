// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createTestViewer, type TestViewerHandle } from '../helpers/create-test-viewer';
import { scratchAssetDocument } from '../helpers/scratch-asset-document';
import type { AssetDocument } from '../../src/core/editor/rv-asset-document';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { newNodeId, setNodeId } from '../../src/core/engine/rv-node-id';
import { getComponentInstances } from '../../src/core/engine/rv-component-instances';
import { getSignalSlotFields, loadSchemaFromSpec } from '../../src/core/engine/rv-component-registry';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { RVMovingUnit } from '../../src/core/engine/rv-mu';
import { RVGrip } from '../../src/core/engine/rv-grip';
import { RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { HANDSHAKE_FAULT } from '../../src/core/storage-locations/transfer/storage-transfer-handshake';
import { getMaterialFlow } from '../../src/core/material-flow/registry';
import { getProblems } from '../../src/core/hmi/problems-store';
import { slotCommand, slotFeedbackValue, slotDeclared } from '../../src/core/engine/rv-slot-io';

let handle: TestViewerHandle | undefined;
let document: AssetDocument | undefined;
afterEach(() => {
  document?.dispose(); document = undefined;
  handle?.dispose(); handle = undefined;
});

type Kind = 'Take' | 'Store' | 'Retrieve' | 'Drop';

async function fixture(mode: 'External' | 'Timed' = 'External', includeTransfer = true, includeSecondStorage = false, unwiredSlot?: string) {
  handle = await createTestViewer('webgl');
  const viewer = handle.viewer;
  viewer.setSimulationPaused('storage-transfer-test', true);
  expect(viewer.features.isActive('storage')).toBe(false);
  expect(viewer.behaviors.ids()).not.toContain('StorageTransfer');
  const root = new Group(); root.name = 'Cell';
  const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
  root.add(body);
  // Real UUID NodeIds, as a web save writes them.
  const ids = new Map<string, string>();
  const idOf = (key: string): string => { if (!ids.has(key)) ids.set(key, newNodeId()); return ids.get(key)!; };
  const node = (name: string, id: string, extras: Record<string, unknown>) => {
    const value = new Object3D(); value.name = name;
    // Extras first: setNodeId writes INTO userData.realvirtual and would be overwritten.
    value.userData.realvirtual = extras; setNodeId(value, idOf(id)); root.add(value); return value;
  };
  node('Rack', 'rack', { StorageLocations: {
    Layout: 'Grid', Aisles: 1, Columns: 3, Levels: 1, Sides: 'One',
  } });
  if (includeSecondStorage) node('OtherRack', 'rack2', { StorageLocations: {
    Layout: 'Grid', Aisles: 1, Columns: 3, Levels: 1, Sides: 'One',
  } });
  node('Arrival', 'infeed', { Sensor: {} });
  node('Departure', 'outfeed', { Sensor: {} });
  const authored: Record<string, unknown> = {
    Mode: mode, Storage: { address: `#${idOf('rack')}` }, Group: 0,
    InfeedSensor: { address: `#${idOf('infeed')}` }, OutfeedSensor: { address: `#${idOf('outfeed')}` },
  };
  // Construct the authored slots from the schema before feature activation.
  for (const [field, spec] of Object.entries(loadSchemaFromSpec('StorageTransfer'))) {
    if (!spec.signal || field === unwiredSlot) continue;
    node(field, field, { [spec.signal]: { Name: field } });
    authored[field] = { type: 'ComponentReference', componentType: spec.signal, address: `#${idOf(field)}` };
  }
  if (includeTransfer) node('Lane', 'transfer', { StorageTransfer: authored });
  // Deliberately no StorageTransfer in this filename: only rv_extras can bind.
  const data = await objectToGlb(root);
  // Runtime HMI scene: keep nodes for document edits/undo, but allow behavior binding
  // (LOP #515; bake-picking 2/13/19, node-identity 7, inspector-editors 6).
  await viewer.loadModel('warehouse-cell.glb', { data, preserveHierarchy: true });
  await viewer.whenSceneReady();
  const registry = viewer.registry!;
  const resolve = (address: string) => {
    const result = registry.resolveRef(viewer.currentModelRoot!, { address });
    if (result.status !== 'resolved') throw new Error(`TestReferenceUnresolved:${address}`);
    return result.node;
  };
  const transfer = resolve(`#${idOf(includeTransfer ? 'transfer' : 'rack')}`);
  const storage = getComponentInstances(resolve(`#${idOf('rack')}`)).find(c => c instanceof RVStorageLocations) as RVStorageLocations;
  const otherStorage = includeSecondStorage
    ? getComponentInstances(resolve(`#${idOf('rack2')}`)).find(c => c instanceof RVStorageLocations) as RVStorageLocations : undefined;
  const infeed = getComponentInstances(resolve(`#${idOf('infeed')}`)).find(c => c instanceof RVSensor) as RVSensor;
  const outfeed = getComponentInstances(resolve(`#${idOf('outfeed')}`)).find(c => c instanceof RVSensor) as RVSensor;
  expect(storage).toBeInstanceOf(RVStorageLocations);
  expect(infeed).toBeInstanceOf(RVSensor); expect(outfeed).toBeInstanceOf(RVSensor);
  expect(viewer.features.isActive('storage')).toBe(true);
  expect(viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toEqual(includeTransfer ? [
    expect.objectContaining({ nodePath: registry.getPathForNode(transfer) }),
  ] : []);
  const store = viewer.signalStore!;
  const plc = store.createWriter('test:storage-plc', 'remote');
  const tick = (count = 1) => { for (let i = 0; i < count; i++) viewer.behaviors.tick(1 / 60); };
  const set = (field: string, value: boolean | number) => plc.set(`Signal${field}`, value);
  const get = (field: string) => store.get(`Signal${field}`);
  const request = (kind: Kind, slot?: number) => {
    if (slot !== undefined) set(`${kind}Slot`, slot);
    set(`${kind}Request`, true); tick();
    expect(get(`${kind}Ack`)).toBe(true); expect(get('Fault')).toBe(0);
    set(`${kind}Request`, false); tick();
    expect(get(`${kind}Ack`)).toBe(false);
  };
  const mu = (name: string) => {
    const value = new Object3D(); value.name = name; value.position.set(12, 3, 8);
    viewer.scene.add(value);
    const moving = new RVMovingUnit(value, 'test', new Vector3(0.2, 0.2, 0.2));
    viewer.transportManager!.mus.push(moving);
    return moving;
  };
  tick();
  return { viewer, registry, transfer, storage, otherStorage, infeed, outfeed, store, set, get, request, tick, mu, data, authored };
}

// Contracts: signals 1/2/4/6/7; plugins 1/2/4/9; node-identity 1/4/5/9/10/13;
// component-model 1/3/4/10; tier-boundary 5/7; inspector-editors 6.
describe('StorageTransfer continuous (2475 phase 5 / 9.17)', () => {
  it('leaves StorageTransfer unbound in an authoring load and binds it on runtime reload', async () => {
    const f = await fixture();
    const address = f.registry.getAddressForNode(f.transfer)!;
    const resolveTransfer = () => {
      const result = f.viewer.registry!.resolveRef(f.viewer.currentModelRoot!, { address });
      if (result.status !== 'resolved') throw new Error(`TestReferenceUnresolved:${address}`);
      return result.node;
    };
    // LOP #515: authoring loads skip behavior binding (bake-picking 2/13/19, node-identity 7).
    await f.viewer.loadModel('warehouse-cell.glb', {
      data: f.data, preserveHierarchy: true, preserveAuthoringHierarchy: true,
    });
    await f.viewer.whenSceneReady();
    const authoringTransfer = resolveTransfer();
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toHaveLength(0);
    for (const slot of getSignalSlotFields('StorageTransfer')) {
      expect(slotDeclared(authoringTransfer, slot.field)).toBeNull();
    }
    expect(authoringTransfer.getObjectByName('Signals')).toBeUndefined();

    await f.viewer.loadModel('warehouse-cell.glb', { data: f.data, preserveHierarchy: true });
    await f.viewer.whenSceneReady();
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toEqual([
      expect.objectContaining({ nodePath: f.viewer.registry!.getPathForNode(resolveTransfer()) }),
    ]);
  });

  it.each(['External', 'Timed'] as const)('books three in and two out in %s, with no physical movement (11a)', async mode => {
    const f = await fixture(mode);
    const mus = [f.mu('A'), f.mu('B'), f.mu('C')];
    const poses = mus.map(mu => ({ parent: mu.node.parent, position: mu.node.position.clone(), quaternion: mu.node.quaternion.clone() }));
    for (let slot = 0; slot < 3; slot++) {
      f.infeed.applyPhysicsResult(mus[slot]); f.tick();
      expect(f.get('InfeedOccupied')).toBe(true); expect(f.get('InfeedMu')).toBe(mus[slot].id);
      f.request('Take'); expect(f.get('CarryMu')).toBe(mus[slot].id);
      // Take never clears the physical sensor.
      expect(f.get('InfeedOccupied')).toBe(true);
      f.infeed.applyPhysicsResult(null); f.tick();
      expect(f.get('InfeedOccupied')).toBe(false); expect(f.get('InfeedMu')).toBe(-1);
      f.request('Store', slot);
      expect(f.storage.model.slotOf({ id: mus[slot].id, gen: 0 })).toBe(slot);
    }
    expect(f.storage.model.stock()).toBe(3); expect(f.get('Stock')).toBe(3);
    for (const slot of [0, 1]) {
      f.request('Retrieve', slot); expect(f.get('CarryMu')).toBe(mus[slot].id);
      expect(f.storage.model.slotOf({ id: mus[slot].id, gen: 0 })).toBe(-1);
      f.request('Drop'); expect(f.get('CarryMu')).toBe(-1);
    }
    expect(f.storage.model.stock()).toBe(1); expect(f.get('Stock')).toBe(1);
    expect(f.storage.model.slotOf({ id: mus[2].id, gen: 0 })).toBe(2);
    expect(f.viewer.transportManager!.mus).toEqual(mus);
    mus.forEach((mu, i) => {
      expect(mu.node.parent).toBe(poses[i].parent);
      expect(mu.node.position.equals(poses[i].position)).toBe(true);
      expect(mu.node.quaternion.equals(poses[i].quaternion)).toBe(true);
      expect(mu.heldBy).toBeNull(); expect(mu.wasCarried).toBeUndefined();
    });
    f.viewer.resetSimulation(); f.tick();
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
    expect(f.get('CarryMu')).toBe(-1);
  });

  it('takes A, observes B without an occupancy edge, and only stores A', async () => {
    const f = await fixture(), a = f.mu('A'), b = f.mu('B');
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take');
    f.infeed.applyPhysicsResult(b); f.tick();
    expect(f.get('InfeedOccupied')).toBe(true); expect(f.get('InfeedMu')).toBe(b.id);
    expect(f.get('CarryMu')).toBe(a.id);
    f.request('Store', 1);
    expect(f.storage.model.describe(1)).toMatchObject({ mu: { id: a.id, gen: 0 } });
    expect(f.storage.model.slotOf({ id: b.id, gen: 0 })).toBe(-1);
    f.request('Take');
    // A held Store acknowledgement cannot book B a second time.
    f.set('StoreSlot', 0); f.set('StoreRequest', true); f.tick();
    const sequence = f.storage.model.state.nextSeq;
    f.set('StoreSlot', 2); f.tick(10);
    expect(f.storage.model.state.nextSeq).toBe(sequence);
    expect(f.storage.model.stock()).toBe(2);
  });

  it('refuses NOT_SET_DOWN until the real grip releases and the request is withdrawn', async () => {
    const f = await fixture(), a = f.mu('A');
    const gripNode = new Object3D(); f.viewer.scene.add(gripNode);
    const grip = new RVGrip(gripNode);
    const physical = grip as unknown as { fix(mu: RVMovingUnit): void; unfix(mu: RVMovingUnit): void };
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take');
    physical.fix(a); expect(a.heldBy).toBe('grip');
    f.set('StoreRequest', true); f.tick();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.NOT_SET_DOWN);
    expect(f.get('StoreAck')).toBe(false); expect(f.storage.model.stock()).toBe(0);
    physical.unfix(a); expect(a.heldBy).toBeNull(); f.tick();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.NOT_SET_DOWN);
    expect(f.get('CarryMu')).toBe(a.id);
    f.set('StoreRequest', false); f.tick(); f.request('Store', 0);
    expect(f.storage.model.stock()).toBe(1);
    grip.dispose();
  });

  it('uses the outfeed sensor for Drop refusal and free feedback', async () => {
    const f = await fixture(), a = f.mu('A'), blocker = f.mu('blocker');
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take'); f.request('Store', 0);
    f.request('Retrieve', 0); f.outfeed.applyPhysicsResult(blocker); f.tick();
    expect(f.get('OutfeedFree')).toBe(false);
    f.set('DropRequest', true); f.tick();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.OUTFEED_OCCUPIED);
    expect(f.get('CarryMu')).toBe(a.id);
    f.outfeed.applyPhysicsResult(null); f.tick();
    expect(f.get('OutfeedFree')).toBe(true); expect(f.get('DropAck')).toBe(false);
    f.set('DropRequest', false); f.tick(); f.request('Drop');
    expect(f.get('CarryMu')).toBe(-1);
  });

  it('blocks requests held across real reset and replays feedback with its own writer', async () => {
    const f = await fixture(), a = f.mu('A');
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take');
    f.set('StoreRequest', true); f.tick(); expect(f.get('StoreAck')).toBe(true);
    f.viewer.resetSimulation(); f.tick();
    expect(f.storage.model.stock()).toBe(0); expect(f.get('StoreAck')).toBe(false);
    const b = f.mu('B'); f.infeed.applyPhysicsResult(b); f.tick(); f.request('Take');
    f.set('StoreSlot', 1); f.tick();
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Fault')).toBe(0);
    f.set('StoreRequest', false); f.tick(); f.request('Store', 1);
    const attempts: Array<[string, string]> = [];
    f.store.setWriteAttemptObserver((signal, writer) => attempts.push([signal, writer]));
    f.viewer.signalReapply.reapplyAll();
    const owner = `component:StorageTransfer:${f.registry.getAddressForNode(f.transfer)}`;
    for (const slot of getSignalSlotFields('StorageTransfer').filter(s => s.direction === 'plcInput')) {
      expect(attempts.filter(([signal, writer]) => signal === slot.field && writer === owner)).toHaveLength(1);
    }
    f.store.setWriteAttemptObserver(null);
  });

  it('releases slots on component removal, restores them on undo, and releases the feature registration', async () => {
    // No reservation is needed below: the unwired control defaults to zero.
    const f = await fixture('External', true, false, 'SignalRetrieveReservation');
    document = scratchAssetDocument(f.viewer);
    const path = f.registry.getPathForNode(f.transfer)!;
    const baseline = f.store.listenerCounts(), replays = f.viewer.signalReapply.size;
    for (let cycle = 0; cycle < 3; cycle++) {
      document.removeComponent(path, 'StorageTransfer');
      await document.whenIdle();
      for (const slot of getSignalSlotFields('StorageTransfer')) {
        expect(f.store.listenerCount(slot.field)).toBe(0);
        expect(slotDeclared(f.transfer, slot.field)).toBeNull();
      }
      expect(f.viewer.signalReapply.size).toBeLessThan(replays);
      await document.undo();
      expect(f.store.listenerCounts()).toEqual(baseline);
      expect(f.viewer.signalReapply.size).toBe(replays);
    }
    // M2: the unwired control must be declared by declareUnwired as a setter,
    // so the declaration snapshot cannot pass with only null control slots.
    expect(slotDeclared(f.transfer, 'SignalRetrieveReservation')).not.toBeNull();
    expect(slotDeclared(f.transfer, 'SignalRetrieveReservation')).toBe('setter');
    const declarationsBeforeDisable = new Map(getSignalSlotFields('StorageTransfer')
      .map(slot => [slot.field, slotDeclared(f.transfer, slot.field)]));
    f.viewer.setPluginUserEnabled('storage-locations', false);
    // Code/type discovery is a module registration; live behavior bindings are released.
    expect(getMaterialFlow('StorageTransfer')).toBeDefined();
    expect(f.viewer.behaviors.ids()).not.toContain('StorageTransfer');
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toHaveLength(0);
    for (const slot of getSignalSlotFields('StorageTransfer')) expect(f.store.listenerCount(slot.field)).toBe(0);
    f.viewer.setPluginUserEnabled('storage-locations', true);
    await f.viewer.whenSceneReady();
    expect(f.viewer.behaviors.ids().filter(id => id === 'StorageTransfer')).toHaveLength(1);
    // M2: enabling must bind the already loaded model before any reload.
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toHaveLength(1);
    expect(slotDeclared(f.transfer, 'SignalRetrieveReservation')).not.toBeNull();
    expect(slotDeclared(f.transfer, 'SignalRetrieveReservation')).toBe('setter');
    expect(new Map(getSignalSlotFields('StorageTransfer')
      .map(slot => [slot.field, slotDeclared(f.transfer, slot.field)]))).toEqual(declarationsBeforeDisable);
    expect(f.store.listenerCounts()).toEqual(baseline);
    expect(f.viewer.signalReapply.size).toBe(replays);
    const enabledMu = f.mu('after reactivation'); f.infeed.applyPhysicsResult(enabledMu); f.tick();
    f.request('Take'); f.request('Store', 0); f.request('Retrieve', 0); f.request('Drop');
    document.dispose(); document = undefined;
    await f.viewer.loadModel('warehouse-cell.glb', {
      data: f.data, preserveHierarchy: true,
    });
    await f.viewer.whenSceneReady();
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toHaveLength(1);
    // Model reload creates a new store; the previous model must retain no listeners.
    const reloadedStore = f.viewer.signalStore!;
    expect(reloadedStore).not.toBe(f.store);
    expect(f.store.listenerCounts().size).toBe(0);
    expect(reloadedStore.listenerCounts()).toEqual(baseline);
    expect(f.viewer.signalReapply.size).toBe(replays);
    f.viewer.clearModel();
    expect(reloadedStore.listenerCounts().size).toBe(0);
    expect(f.viewer.signalReapply.size).toBe(0);
  });

  it.skipIf(!__RV_HAS_PRIVATE__)('hands slots to DES and back repeatedly without accumulating signal subscriptions (requires Private DES runner)', async () => {
    const f = await fixture();
    const kernel = f.viewer.simulationKernel!;
    expect(kernel.hasDesRunner()).toBe(true);
    const baseline = f.store.listenerCounts(), replays = f.viewer.signalReapply.size;
    for (let cycle = 0; cycle < 3; cycle++) {
      kernel.setMode('des'); expect(kernel.mode).toBe('des');
      expect(f.store.listenerCounts()).toEqual(baseline);
      expect(f.viewer.signalReapply.size).toBe(replays);
      // A continuous tick cannot process a command while DES owns the slots.
      f.set('TakeRequest', true); f.viewer.behaviors.tick(1 / 60);
      expect(f.get('TakeAck')).toBe(false);
      kernel.setMode('continuous'); expect(kernel.mode).toBe('continuous');
      expect(f.store.listenerCounts()).toEqual(baseline);
      expect(f.viewer.signalReapply.size).toBe(replays);
      expect(f.get('CarryMu')).toBe(-1);
      f.set('TakeRequest', false); f.tick();
      const a = f.mu(`A${cycle}`); f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take');
    }
    f.viewer.clearModel();
    expect(f.viewer.signalReapply.size).toBe(0);
    expect(f.store.listenerCounts().size).toBe(0);
  });
});

describe('StorageTransfer continuous review regressions', () => {
  it('applies its own Group field edits and undo/redo without hierarchy events (G1)', async () => {
    const f = await fixture();
    f.storage.Aisles = 2; f.viewer.resetSimulation();
    for (const slot of [0, 1, 3]) expect(f.storage.model.occupy(slot, { id: 900 + slot, gen: 0 })).toBeNull();
    f.tick(); expect(f.get('Stock')).toBe(2);
    document = scratchAssetDocument(f.viewer);
    const structure = vi.fn();
    const off = f.viewer.on('editor-structure-changed', structure);
    try {
      const path = f.registry.getPathForNode(f.transfer)!;
      await document.setFieldAwaited(path, 'StorageTransfer', 'Group', 1, 0);
      f.tick(); expect(f.get('Stock')).toBe(1);
      f.request('Retrieve', 3); expect(f.get('CarryMu')).toBe(903); f.request('Drop');
      await document.undo(); f.tick(); expect(f.get('Stock')).toBe(2);
      f.request('Retrieve', 0); expect(f.get('CarryMu')).toBe(900); f.request('Drop');
      await document.redo(); f.tick(); expect(f.get('Stock')).toBe(0);
      expect(structure).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('applies its own Storage reference edits and undo/redo without hierarchy events (G1)', async () => {
    const f = await fixture('External', true, true);
    // A second real storage component in this same document, with a distinct
    // occupancy lifetime. Editing only the reference must switch stock/listeners.
    document = scratchAssetDocument(f.viewer);
    const other = f.otherStorage!;
    expect(other).toBeInstanceOf(RVStorageLocations);
    expect(f.storage.model.occupy(0, { id: 910, gen: 0 })).toBeNull();
    for (const slot of [0, 1]) expect(other.model.occupy(slot, { id: 920 + slot, gen: 0 })).toBeNull();
    f.tick(); expect(f.get('Stock')).toBe(1);
    const structure = vi.fn(), off = f.viewer.on('editor-structure-changed', structure);
    try {
      const path = f.registry.getPathForNode(f.transfer)!;
      const reference = { type: 'ComponentReference', componentType: 'StorageLocations', address: f.registry.getAddressForNode(other.node)! };
      await document.setFieldAwaited(path, 'StorageTransfer', 'Storage', reference, f.authored.Storage);
      f.tick(); expect(f.get('Stock')).toBe(2);
      f.request('Retrieve', 1); expect(f.get('CarryMu')).toBe(921); f.request('Drop');
      expect(f.storage.model.stock()).toBe(1); expect(other.model.stock()).toBe(1);
      await document.undo(); f.tick(); expect(f.get('Stock')).toBe(1);
      f.request('Retrieve', 0); expect(f.get('CarryMu')).toBe(910); f.request('Drop');
      await document.redo(); f.tick(); expect(f.get('Stock')).toBe(1);
      f.request('Retrieve', 0); expect(f.get('CarryMu')).toBe(920); f.request('Drop');
      expect(other.model.stock()).toBe(0);
      expect(structure).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('binds editor StorageTransfer additions symmetrically through undo/remove/redo and saves no removed signals (R2)', async () => {
    const f = await fixture('External', false);
    document = scratchAssetDocument(f.viewer);
    const path = f.registry.getPathForNode(f.transfer)!;
    const binds = () => f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer');
    const baselineReplays = f.viewer.signalReapply.size;
    document.addComponent(path, 'StorageTransfer', f.authored);
    await document.whenIdle(); f.tick();
    expect(binds()).toHaveLength(1);
    const a = f.mu('added after load'); f.infeed.applyPhysicsResult(a); f.tick();
    f.request('Take'); f.request('Store', 0); f.request('Retrieve', 0); f.request('Drop');
    expect(f.storage.model.stock()).toBe(0); expect(f.get('CarryMu')).toBe(-1);
    const assertReleased = async () => {
      expect(binds()).toHaveLength(0);
      // StorageTransfer uses slot-io and never generates a Signals container.
      // Generated-signal removal itself is proven in behavior-register-release;
      // the checks here cover payload leftovers, signalReapply and listeners.
      expect(f.transfer.children.filter(node => node.name === 'Signals')).toEqual([]);
      expect(f.viewer.signalReapply.size).toBe(baselineReplays);
      for (const slot of getSignalSlotFields('StorageTransfer')) expect(f.store.listenerCount(slot.field)).toBe(0);
      const saved = await new GLTFLoader().parseAsync(await exportAssetGlb(f.viewer.currentModelRoot!), '');
      const leftovers: string[] = [];
      saved.scene.traverse(node => {
        if (node.name === 'Signals' || node.userData.realvirtual?.StorageTransfer) leftovers.push(node.name);
      });
      expect(leftovers).toEqual([]);
    };
    await document.undo(); await assertReleased();
    // Change the occupancy lifetime while no transfer is bound. Redo must
    // resolve the current model and publish its current stock immediately.
    f.viewer.resetSimulation();
    expect(f.storage.model.occupy(0, { id: 999, gen: 0 })).toBeNull();
    await document.redo(); expect(binds()).toHaveLength(1); expect(f.get('Stock')).toBe(1);
    document.removeComponent(path, 'StorageTransfer'); await document.whenIdle(); await assertReleased();
    await document.undo(); expect(binds()).toHaveLength(1); expect(f.get('Stock')).toBe(1);
    await document.redo(); await assertReleased();
    // A subsequent add uses the current authored Group, rather than the old
    // self/adapter retained by the former bind.
    f.storage.Aisles = 2; f.viewer.resetSimulation();
    document.addComponent(path, 'StorageTransfer', { ...f.authored, Group: 1 }); await document.whenIdle();
    const b = f.mu('current props'); f.infeed.applyPhysicsResult(b); f.tick();
    f.request('Take'); f.request('Store', 3);
    expect(f.storage.model.stock(0)).toBe(0); expect(f.storage.model.stock(1)).toBe(1);
    await document.undo(); await assertReleased();
    await document.redo(); expect(binds()).toHaveLength(1); expect(f.get('Stock')).toBe(1);
  });

  it('does not bind an editor-added Conveyor or create generated Signals on undo/redo (R2)', async () => {
    const f = await fixture();
    const bind = vi.fn();
    const off = f.viewer.behaviors.register('editor-conveyor-probe', {
      type: 'Conveyor', models: [], bind: rv => {
        bind(); rv.signal('Unexpected', { type: 'PLCInputBool', initialValue: false });
      },
    });
    try {
      document = scratchAssetDocument(f.viewer);
      const path = f.registry.getPathForNode(f.outfeed.node)!;
      const baseline = f.viewer.behaviors.activeCount;
      document.addComponent(path, 'Conveyor', {}); await document.whenIdle();
      await document.undo(); await document.redo();
      expect(bind).not.toHaveBeenCalled();
      expect(f.viewer.behaviors.activeCount).toBe(baseline);
      expect(f.outfeed.node.getObjectByName('Signals')).toBeUndefined();
    } finally { off(); }
  });

  it('releases a deleted transfer node and rebinds it on undo/redo restoration (R2)', async () => {
    const f = await fixture();
    document = scratchAssetDocument(f.viewer);
    const path = f.registry.getPathForNode(f.transfer)!;
    const binds = () => f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer');
    document.deleteNode(path); await document.whenIdle();
    expect(binds()).toHaveLength(0);
    expect(slotDeclared(f.transfer, 'SignalTakeAck')).toBeNull();
    await document.undo(); expect(binds()).toHaveLength(1);
    const a = f.mu('restored node'); f.infeed.applyPhysicsResult(a); f.tick();
    f.request('Take'); f.request('Store', 0); f.request('Retrieve', 0); f.request('Drop');
    await document.redo(); expect(binds()).toHaveLength(0);
    await document.undo(); expect(binds()).toHaveLength(1);
    expect(slotDeclared(f.transfer, 'SignalTakeAck')).not.toBeNull();
  });

  it('wakes a duplicate through claim release without an editor notification or fixed tick (R1)', async () => {
    const f = await fixture();
    document = scratchAssetDocument(f.viewer);
    const peer = f.outfeed.node;
    const fields: Record<string, unknown> = { ...f.authored };
    for (const slot of getSignalSlotFields('StorageTransfer')) delete fields[slot.field];
    document.addComponent(f.registry.getPathForNode(peer)!, 'StorageTransfer', fields);
    await document.whenIdle();
    expect(slotDeclared(peer, 'SignalRetrieveAck')).toBeNull();
    // This API tears down the owner's claim without sending structure-changed.
    expect(f.viewer.behaviors.releasePayloadType(f.transfer, 'StorageTransfer')).toBe(true);
    await Promise.resolve();
    expect(slotDeclared(peer, 'SignalRetrieveAck')).not.toBeNull();
    expect(f.viewer.behaviors.getActiveBinds().filter(b => b.behaviorId === 'StorageTransfer')).toHaveLength(1);
    const a = f.mu('takeover'); f.infeed.applyPhysicsResult(a); f.tick();
    slotCommand(peer, 'SignalTakeRequest', true); f.tick();
    expect(slotFeedbackValue(peer, 'SignalTakeAck')).toBe(true);
  });

  it('re-resolves removed, undone and re-created storage and releases the old stock listener', async () => {
    const f = await fixture();
    document = scratchAssetDocument(f.viewer);
    const path = f.registry.getPathForNode(f.storage.node)!;
    const oldModel = f.storage.model;
    const staleStock = vi.spyOn(oldModel, 'stock');
    const disposedModel = vi.spyOn(f.storage, 'model', 'get');
    document.removeComponent(path, 'StorageLocations'); await document.whenIdle();
    // From this point the old component must never be read by dirty ticks or replays.
    disposedModel.mockClear(); staleStock.mockClear();
    f.set('TakeRequest', true); expect(() => f.tick(4)).not.toThrow();
    f.viewer.signalReapply.reapplyAll();
    expect(disposedModel).not.toHaveBeenCalled(); expect(staleStock).not.toHaveBeenCalled();
    await document.undo(); f.set('TakeRequest', false); f.tick();
    const restored = getComponentInstances(f.storage.node).find(c => c instanceof RVStorageLocations) as RVStorageLocations;
    expect(restored).toBeInstanceOf(RVStorageLocations); expect(restored).not.toBe(f.storage);
    const a = f.mu('after undo'); f.infeed.applyPhysicsResult(a); f.tick();
    f.request('Take'); f.request('Store', 0);
    expect(restored.model.stock()).toBe(1); expect(f.get('Stock')).toBe(1);
    // The model no longer listened to must not dirty the current transfer.
    const oldReads = staleStock.mock.calls.length;
    const currentReads = vi.spyOn(restored.model, 'stock');
    oldModel.occupy(0, { id: 99999, gen: 0 }); f.tick();
    expect(currentReads).not.toHaveBeenCalled(); currentReads.mockRestore();
    expect(staleStock.mock.calls.length).toBe(oldReads);
    expect(f.get('Stock')).toBe(1);
    f.viewer.resetSimulation(); f.tick();
    expect(f.get('Stock')).toBe(0);
    // Undo registered this storage's RESET after the transfer. START must bind
    // the new occupancy model, including its stock listener.
    const resetMu = f.mu('stock after recreated storage reset');
    restored.model.occupy(0, { id: resetMu.id, gen: 0 }); f.tick();
    expect(f.get('Stock')).toBe(1);
    document.removeComponent(path, 'StorageLocations'); await document.whenIdle();
    document.addComponent(path, 'StorageLocations', { Layout: 'Grid', Aisles: 1, Columns: 3, Levels: 1, Sides: 'One' });
    await document.whenIdle(); f.tick();
    const replacement = getComponentInstances(f.storage.node).find(c => c instanceof RVStorageLocations) as RVStorageLocations;
    expect(replacement).not.toBe(restored); expect(f.get('Stock')).toBe(0);
    const b = f.mu('after recreation'); f.infeed.applyPhysicsResult(b); f.tick();
    f.request('Take'); f.request('Store', 1);
    expect(replacement.model.stock()).toBe(1);
    expect(disposedModel).not.toHaveBeenCalled();
    disposedModel.mockRestore(); staleStock.mockRestore();
  });

  it.each([0, 1])('enforces group ownership for an added continuous lane in group %i', async group => {
    const f = await fixture();
    f.storage.Aisles = 2; f.viewer.resetSimulation(); f.tick();
    document = scratchAssetDocument(f.viewer);
    const peer = f.outfeed.node;
    // Local slots give the second transfer completely independent controls/feedback.
    const fields: Record<string, unknown> = { ...f.authored, Group: group };
    for (const slot of getSignalSlotFields('StorageTransfer')) delete fields[slot.field];
    document.addComponent(f.registry.getPathForNode(peer)!, 'StorageTransfer', fields);
    await document.whenIdle(); f.tick();
    const a = f.mu('A'), b = f.mu('B');
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take');
    f.infeed.applyPhysicsResult(b); f.tick();
    slotCommand(peer, 'SignalTakeRequest', true); f.tick();
    if (group === 0) {
      const problem = getProblems().find(p => p.code === 'storage-transfer-duplicate-group');
      expect(problem?.detail).toContain(f.transfer.name); expect(problem?.detail).toContain(peer.name);
      expect(slotDeclared(peer, 'SignalTakeAck')).toBeNull();
      expect(slotFeedbackValue(peer, 'SignalTakeAck')).not.toBe(true);
      f.request('Store', 0); f.request('Retrieve', 0); f.request('Drop');
      expect(f.storage.model.stock()).toBe(0);
    } else {
      expect(slotFeedbackValue(peer, 'SignalTakeAck')).toBe(true);
      slotCommand(peer, 'SignalTakeRequest', false); f.tick();
      f.set('StoreSlot', 0); f.set('StoreRequest', true);
      slotCommand(peer, 'SignalStoreSlot', 3); slotCommand(peer, 'SignalStoreRequest', true); f.tick();
      expect(f.get('StoreAck')).toBe(true); expect(slotFeedbackValue(peer, 'SignalStoreAck')).toBe(true);
      expect(f.storage.model.stock(0)).toBe(1); expect(f.storage.model.stock(1)).toBe(1);
      expect(f.storage.model.slotOf({ id: a.id, gen: 0 })).toBe(0);
      expect(f.storage.model.slotOf({ id: b.id, gen: 0 })).toBe(3);
      f.set('StoreRequest', false); slotCommand(peer, 'SignalStoreRequest', false); f.tick();
      f.set('RetrieveSlot', 0); f.set('RetrieveRequest', true);
      slotCommand(peer, 'SignalRetrieveSlot', 3); slotCommand(peer, 'SignalRetrieveRequest', true); f.tick();
      expect(f.get('RetrieveAck')).toBe(true); expect(slotFeedbackValue(peer, 'SignalRetrieveAck')).toBe(true);
      expect(f.storage.model.stock()).toBe(0);
    }
  });

  it('does not map 24000 place facts on dirty continuous ticks', async () => {
    const f = await fixture(); Object.assign(f.storage, { Aisles: 1, Columns: 200, Levels: 60, Sides: 'Two' }); f.viewer.resetSimulation(); f.tick();
    expect(f.storage.placeCount).toBe(24000);
    const map = vi.spyOn(f.storage.model.state.slots, 'map');
    for (let i = 0; i < 12; i++) {
      const a = f.mu(`A${i}`); f.infeed.applyPhysicsResult(a); f.tick();
      f.request('Take'); f.request('Store', i); f.request('Retrieve', i); f.request('Drop');
    }
    expect(map).not.toHaveBeenCalled(); expect(f.storage.model.stock()).toBe(0);
    map.mockRestore();
  });

  it('requires and consumes the outbound reservation token in continuous Retrieve', async () => {
    const f = await fixture(), a = f.mu('A');
    f.infeed.applyPhysicsResult(a); f.tick(); f.request('Take'); f.request('Store', 0);
    const token = f.storage.model.reserve(0, '#dispatcher') as number;
    expect(token).toBeGreaterThan(0);
    for (const wrong of [0, token + 1]) {
      f.set('RetrieveReservation', wrong); f.set('RetrieveRequest', true); f.tick();
      expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_RESERVED);
      expect(f.storage.model.stock()).toBe(1); expect(f.get('CarryMu')).toBe(-1);
      f.set('RetrieveRequest', false); f.tick();
    }
    f.set('RetrieveReservation', token); f.request('Retrieve', 0);
    expect(f.get('CarryMu')).toBe(a.id);
    expect(f.storage.model.describe(0)).toMatchObject({ reservation: 0, owner: null });
    f.request('Drop');
  });

  it.skipIf(!__RV_HAS_PRIVATE__)('clears FILLED storage on both kernel mode switches and on the scene-loaded runner reset (requires Private DES runner)', async () => {
    const f = await fixture();
    const kernel = f.viewer.simulationKernel!;
    expect(kernel.hasDesRunner()).toBe(true);
    for (const slot of [0, 1]) {
      const a = f.mu(`continuous${slot}`); f.infeed.applyPhysicsResult(a); f.tick();
      f.request('Take'); f.request('Store', slot);
    }
    expect(f.storage.model.stock()).toBe(2);
    kernel.setMode('des'); expect(kernel.mode).toBe('des');
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
    // Direct DES runner interface is exercised in the node suite; here use the
    // real kernel's public control and the viewer's scene-loaded reset listener.
    const control = kernel.desControl()!;
    const runner = control as unknown as {
      createMU(): { id: number; generation: number };
      liveInstances: Array<{ self: { root: Object3D }; adapter: { acceptMU(mu: unknown): boolean } }>;
      getManager(): { processAnimated(dt: number): number };
    };
    const lane = runner.liveInstances.find(i => i.self.root === f.transfer)!;
    const drain = () => { expect(runner.getManager().processAnimated(0)).toBeLessThan(10000); };
    const request = (kind: Kind, slot?: number) => {
      if (slot !== undefined) f.set(`${kind}Slot`, slot);
      f.set(`${kind}Request`, true); drain(); expect(f.get(`${kind}Ack`)).toBe(true);
      f.set(`${kind}Request`, false); drain();
    };
    const fill = () => {
      for (const slot of [0, 1]) {
        expect(lane.adapter.acceptMU(runner.createMU())).toBe(true); drain();
        request('Take'); request('Store', slot);
      }
      expect(f.storage.model.stock()).toBe(2);
    };
    fill(); request('Retrieve', 0); request('Drop');
    // Fill back to two before the real scene-loaded reset path.
    expect(lane.adapter.acceptMU(runner.createMU())).toBe(true); drain(); request('Take'); request('Store', 0);
    f.viewer.emit('scene-loaded', undefined as never);
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
    fill();
    kernel.setMode('continuous'); expect(kernel.mode).toBe('continuous');
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
    const fresh = f.mu('fresh continuous'); f.infeed.applyPhysicsResult(fresh); f.tick();
    f.request('Take'); f.request('Store', 0); f.request('Retrieve', 0); f.request('Drop');
    expect(f.storage.model.stock()).toBe(0);
  });
});

it('refreshes only live transfers on structural notifications without walking the scene (L2)', async () => {
  const f = await fixture();
  const walk = vi.spyOn(f.registry, 'forEachNode');
  f.viewer.emit('editor-structure-changed', { source: 'asset-editor' }); f.tick();
  expect(walk).not.toHaveBeenCalled();
  walk.mockRestore();
});
