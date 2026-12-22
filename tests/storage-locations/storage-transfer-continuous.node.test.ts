// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import * as instances from '../../src/core/engine/rv-component-instances';
import * as schema from '../../src/core/engine/rv-component-registry';
import * as problems from '../../src/core/hmi/problems-store';
import * as handshake from '../../src/core/storage-locations/transfer/storage-transfer-handshake';
import * as signals from '../../src/core/storage-locations/transfer/storage-transfer-signals';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { slotCommand, slotDeclared, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import type { MaterialFlowSelf } from '../../src/core/material-flow/material-flow-self';
import { RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { ContinuousStorageTransfer, retryContinuousTransferGroup } from '../../src/core/storage-locations/transfer/storage-transfer-continuous';
import { onTransferGroupReleased } from '../../src/core/storage-locations/transfer/storage-transfer-booking';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  vi.restoreAllMocks(); problems.resetProblemsForTests();
});

function fixture() {
  // The lazy StorageTransfer definition normally registers this schema before
  // constructing adapters. This unit fixture bypasses that feature load, but
  // still needs its real Group default and signal-slot declarations.
  schema.registerComponentSchema('StorageTransfer', schema.loadSchemaFromSpec('StorageTransfer'));
  const scene = new Scene(); scene.name = 'Cell'; setNodeId(scene, 'cell');
  const rack = new Object3D(); rack.name = 'Rack'; setNodeId(rack, 'rack'); scene.add(rack);
  const registry = new NodeRegistry(); registry.registerDocument(scene);
  registry.registerNode('Rack', rack);
  const store = new SignalStore();
  const storage = new RVStorageLocations(rack);
  Object.assign(storage, { Layout: 'Grid', Aisles: 1, Columns: 3, Levels: 1, Sides: 'One' });
  instances.setComponentInstance(rack, storage);
  storage.init({ registry } as ComponentContext);
  cleanups.push(() => storage.dispose());
  const make = (name: string, fields: Record<string, unknown> = {}) => {
    const root = new Object3D(); root.name = name; setNodeId(root, name.toLowerCase()); scene.add(root);
    root.userData.realvirtual.StorageTransfer = { Storage: { address: '#rack' }, ...fields };
    registry.registerNode(name, root);
    registry.registerSubtreeIds(root);
    const self = { root, mode: 'continuous', viewer: { registry, signalStore: store } } as unknown as MaterialFlowSelf;
    const adapter = new ContinuousStorageTransfer(self);
    cleanups.push(() => adapter.dispose());
    return { root, adapter };
  };
  return { storage, registry, make };
}

// Plugins 4/9, signals 2/6/7: failures are lifecycle-driven, never tick-driven.
describe('continuous transfer failure latch (R1)', () => {
  it.each(['missing Storage', 'unresolved Storage', 'removed StorageLocations', 'bad Group'] as const)(
    'does not resolve, look up components/defaults or report per tick after %s', failure => {
      const f = fixture();
      const fields = failure === 'missing Storage' ? { Storage: null }
        : failure === 'unresolved Storage' ? { Storage: { address: '#absent' } }
        : failure === 'bad Group' ? { Group: -1 } : {};
      if (failure === 'removed StorageLocations') f.storage.dispose();
      const resolve = vi.spyOn(f.registry, 'resolveRef');
      const components = vi.spyOn(instances, 'getComponentInstances');
      const defaults = vi.spyOn(schema, 'getSchemaDefaults');
      const report = vi.spyOn(problems, 'reportProblem');
      const { root, adapter } = f.make('Invalid', fields);
      expect(report).toHaveBeenCalledTimes(1);
      const counts = [resolve, components, defaults, report].map(spy => spy.mock.calls.length);
      for (let i = 0; i < 120; i++) adapter.tick();
      expect([resolve, components, defaults, report].map(spy => spy.mock.calls.length)).toEqual(counts);
      expect(slotDeclared(root, 'SignalTakeAck')).toBeNull();
      // A lifecycle refresh may retry once, and another tick batch stays inert.
      adapter.refresh(false);
      expect(report).toHaveBeenCalledTimes(2);
      const retried = [resolve, components, defaults, report].map(spy => spy.mock.calls.length);
      for (let i = 0; i < 120; i++) adapter.tick();
      expect([resolve, components, defaults, report].map(spy => spy.mock.calls.length)).toEqual(retried);
    },
  );

  it('keeps the duplicate loser inert and wakes it once through the owner claim release', async () => {
    const f = fixture(), owner = f.make('Owner');
    expect(slotDeclared(owner.root, 'SignalTakeAck')).not.toBeNull();
    const resolve = vi.spyOn(f.registry, 'resolveRef');
    const components = vi.spyOn(instances, 'getComponentInstances');
    const defaults = vi.spyOn(schema, 'getSchemaDefaults');
    const report = vi.spyOn(problems, 'reportProblem');
    const refused = f.make('Refused');
    expect(problems.getProblems().filter(p => p.code === 'storage-transfer-duplicate-group')).toMatchObject([
      { detail: 'Refused: Group 0 of storage Rack is already served by Owner; Refused stays inactive.' },
    ]);
    const counts = [resolve, components, defaults, report].map(spy => spy.mock.calls.length);
    for (let i = 0; i < 120; i++) refused.adapter.tick();
    expect([resolve, components, defaults, report].map(spy => spy.mock.calls.length)).toEqual(counts);
    expect(slotDeclared(refused.root, 'SignalTakeAck')).toBeNull();
    const retry = vi.fn((model, group) => retryContinuousTransferGroup(refused.root, model, group));
    cleanups.push(onTransferGroupReleased(retry));
    owner.adapter.dispose();
    await Promise.resolve();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(slotDeclared(refused.root, 'SignalTakeAck')).not.toBeNull();
    expect(problems.getProblems().filter(p => p.code === 'storage-transfer-duplicate-group')).toEqual([]);
    expect(f.storage.model.occupy(0, { id: 9, gen: 0 })).toBeNull();
    slotCommand(refused.root, 'SignalRetrieveRequest', true); refused.adapter.tick();
    expect(slotFeedbackValue(refused.root, 'SignalRetrieveAck')).toBe(true);
    expect(f.storage.model.stock()).toBe(0);
  });
});

it('reuses the slot accessor and feedback object across dirty ticks (R4)', () => {
  const f = fixture();
  const steps = vi.spyOn(handshake, 'stepHandshake');
  const binds = vi.spyOn(signals, 'bindTransferSignals');
  const { root, adapter } = f.make('Lane');
  expect(binds).toHaveBeenCalledOnce();
  expect(slotDeclared(root, 'SignalRetrieveAck')).not.toBeNull();
  const publish = vi.spyOn(binds.mock.results[0].value, 'publish');
  for (let i = 0; i < 8; i++) {
    expect(f.storage.model.occupy(0, { id: i, gen: 0 })).toBeNull();
    slotCommand(root, 'SignalRetrieveRequest', true); adapter.tick();
    expect(slotFeedbackValue(root, 'SignalRetrieveAck')).toBe(true);
    slotCommand(root, 'SignalRetrieveRequest', false); adapter.tick();
    slotCommand(root, 'SignalDropRequest', true); adapter.tick();
    expect(slotFeedbackValue(root, 'SignalDropAck')).toBe(true);
    slotCommand(root, 'SignalDropRequest', false); adapter.tick();
  }
  expect(steps.mock.calls.length).toBeGreaterThan(8);
  expect(new Set(steps.mock.calls.map(call => call[2].placeFacts)).size).toBe(1);
  expect(new Set(publish.mock.calls.map(call => call[0])).size).toBe(1);
  expect(f.storage.model.stock()).toBe(0);
});
