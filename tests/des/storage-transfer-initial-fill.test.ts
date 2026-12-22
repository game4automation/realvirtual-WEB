// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { storageTransferFixture } from './storage-transfer-fixture';
import { TIMED_STATE, type TimedTransferState } from '../../src/core/storage-locations/transfer/storage-transfer-timed';
import { RVStorageModel } from '../../src/core/storage-locations/rv-storage-model';
import { getProblems } from '../../src/core/hmi/problems-store';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';

afterEach(() => vi.restoreAllMocks());

type Fixture = ReturnType<typeof storageTransferFixture>;
const timed = (f: Fixture) => f.self.prop[TIMED_STATE] as unknown as TimedTransferState;
function advance(f: Fixture, time: number): void {
  expect(f.manager.processAnimated(time - f.manager.currentTime)).toBeLessThan(10000);
  expect(f.manager.currentTime).toBeCloseTo(time, 8);
}
function fixture(percent: number, options: {
  seed?: number; headless?: boolean; blocked?: boolean; groups?: number[]; count?: number;
  interval?: number; columns?: number; source?: boolean; strategy?: 'NearestFree' | 'Random';
  fillSource?: unknown; beforeStart?: NonNullable<Parameters<typeof storageTransferFixture>[3]>['beforeStart'];
} = {}) {
  return storageTransferFixture(options.count ?? 0, true, options.groups ?? [0], {
    identityFrame: true, rngVersion: 2, seed: options.seed, sourceTemplate: true,
    headless: options.headless, blockedOutfeed: options.blocked,
    beforeStart: options.beforeStart,
    storage: { Aisles: 2, Columns: options.columns ?? 12, InitialFill: percent,
      FillFromSource: options.fillSource === undefined
        ? options.source === false ? null : { type: 'ComponentReference', componentType: 'Source', address: '#source' }
        : options.fillSource,
      FirstColumnOffset: 1000, FirstLevelOffset: 0, ColumnPitch: 1000,
      StorageStrategy: options.strategy ?? 'NearestFree' },
    transfer: { Mode: 'Timed', TravelSpeed: 1000, LiftSpeed: 500, TravelAcceleration: 500,
      LiftAcceleration: 250, ForkTime: 1, RetrievalInterval: options.interval ?? 0, MaxPendingRetrievals: 2 },
  });
}
function signature(f: Fixture, group = 0) {
  return f.storage.slotsOfGroup(group).map(slot => ({ slot, seq: f.storage.model.state.slots[slot].seq }));
}

describe('StorageTransfer initial fill (2475 4.2 / 9.8 b)', () => {
  for (const percent of [50, 100]) {
    it(`fills ${percent}% of enabled places only, including a disabled place at 100%`, () => {
      const f = fixture(percent, { beforeStart: ({ storage }) => {
        const groups = Array.from({ length: storage.placeCount }, (_, slot) => storage.groupOf(slot)!);
        const model = new RVStorageModel({ groups, enabled: groups.map((_, slot) => slot !== 0) }, groups.map(() => 0));
        vi.spyOn(storage, 'model', 'get').mockReturnValue(model);
      } });
      const expected = Math.floor(11 * percent / 100);
      expect(f.storage.model.state.slots[0].mu).toBeNull();
      expect(f.storage.model.stock(0)).toBe(expected);
      expect(f.transfer.currentLoad).toBe(expected);
      expect(timed(f).initialStock).toBe(expected);
      expect(f.storage.model.fill(0)).toBe(expected / 11);
      expect(getProblems().filter(p => p.componentType === 'StorageTransfer')).toEqual([]);
    });
  }

  for (const [name, ref, diagnostic] of [
    ['malformed', 'Source', 'StorageTransferFillSourceAddressRequired'],
    ['unresolved', { address: '#missing' }, 'StorageTransferFillSourceUnresolved'],
    ['not bound in DES', { address: '#rack' }, 'StorageTransferFillSourceNotBound'],
    ['refused', { address: '#source' }, 'StorageTransferInitialFillRefused'],
    ['missing pose', { address: '#source' }, 'StorageTransferPlacePoseMissing'],
  ] as const) {
    it(`reports ${name} initial fill without aborting other generators or normal transfers (F13)`, () => {
      let restorePose: (() => void) | undefined;
      const f = fixture(100, { count: 1, groups: [0, 1], fillSource: ref,
        beforeStart: ({ storage, nodes, runner }) => {
          // The second source/sink form a separate model line. Its generator
          // starts after the first transfer's failing onGenerate.
          const instance = (node: typeof nodes[number]['sourceNode']) => runner.liveInstances.find(i => i.self.root === node)!.adapter;
          // Send the normal arrival after startup, so a refusal here applies
          // specifically to initial fill and cannot intercept the source kick.
          nodes[0].sourceNode.userData.realvirtual.Source.AutomaticGeneration = false;
          instance(nodes[0].sourceNode).self.prop.AutomaticGeneration = false;
          const source = instance(nodes[1].sourceNode), sink = instance(nodes[1].sinkNode);
          source.nextComponents = [sink]; sink.previousComponents = [source];
          if (name === 'refused') vi.spyOn(instance(nodes[0].transferNode), 'acceptMU').mockReturnValueOnce(false);
          if (name === 'missing pose') {
            const pose = vi.spyOn(storage, 'worldOf').mockReturnValue(null);
            restorePose = () => pose.mockRestore();
          }
        } });
      expect(getProblems().some(p => p.code === 'storage-transfer-configuration' && p.detail?.includes(diagnostic))).toBe(true);
      expect(timed(f).initialStock).toBe(0);
      expect(f.lane(1).sink.totalProcessed).toBe(1);
      expect(f.lane(1).sink.currentLoad).toBe(0);
      restorePose?.();
      f.self.in(0, 'ProcessComplete'); f.drain();
      const source = f.runner.liveInstances.find(i => i.adapter === f.source)!;
      expect(f.transfer.acceptMU(source.self.spawn() as unknown as DESMU)).toBe(true);
      f.drain();
      advance(f, 50);
      expect(timed(f)).toMatchObject({ initialStock: 0, received: 1, stored: 1 });
      expect(f.storage.model.stock(0)).toBe(1);
      expect(f.transfer.currentLoad).toBe(1);
    });
  }

  it('reports each unserved initial-fill group and releases the Problems entry with its run (T-3)', () => {
    const f = fixture(100);
    expect(f.storage.model.stock(0)).toBe(12);
    expect(f.storage.model.stock(1)).toBe(0);
    const problem = getProblems().find(p => p.id === 'storage-fill:#rack:1');
    expect(problem).toMatchObject({ code: 'storage-transfer-configuration', componentType: 'StorageLocations' });
    expect(problem?.detail).toContain('Group 1 has no StorageTransfer');
    f.runner.dispose();
    expect(getProblems().find(p => p.id === problem!.id)).toBeUndefined();
  });

  it('reports unserved initial-fill groups even when the model has no transfers (T-3)', () => {
    const f = fixture(100, { beforeStart: ({ nodes, runner }) => {
      // Disable the authored transfer before the feature's whole-scene check.
      delete nodes[0].transferNode.userData.realvirtual.StorageTransfer;
      // Binding already captured its definition; keep it inert in this fixture.
      runner.liveInstances.find(i => i.self.root === nodes[0].transferNode)!.self.disable('Removed transfer in unserved-group fixture');
    } });
    expect(getProblems().filter(p => p.id.startsWith('storage-fill:#rack:'))).toHaveLength(2);
    expect(f.storage.model.stock()).toBe(0);
  });

  for (const headless of [false, true]) {
    for (const percent of [0, 50, 100]) {
      it(`fills ${percent}% from the addressed source template; headless=${headless}`, () => {
        const f = fixture(percent, { headless });
        const expected = 12 * percent / 100;
        expect(f.storage.model.stock(0)).toBe(expected);
        expect(f.storage.model.stock(1)).toBe(0); // No transfer owns this group.
        expect(f.transfer.currentLoad).toBe(expected);
        expect(timed(f)).toMatchObject({ initialStock: expected, stored: 0, received: 0, retrieved: 0 });
        expect(f.get('Stock')).toBe(expected);
        expect(f.source.totalProcessed).toBe(0); // Initial fill is not line throughput.
        for (const slot of f.storage.slotsOfGroup(0)) {
          const place = f.storage.model.state.slots[slot];
          if (!place.mu) continue;
          const mu = f.manager.getMUByRef(place.mu)! as DESMU;
          expect(mu.currentComponent).toBe(f.transfer);
          const source = f.runner.liveInstances.find(i => i.adapter === f.source)!;
          expect(mu.visualTemplateId).toBe(`source:${source.desId}`);
          expect(new Vector3(...mu.restoredPosition!).distanceTo(f.storage.worldOf(slot)!)).toBeLessThan(1e-9);
          if (headless) expect(mu.visual).toBeNull();
          else {
            expect(mu.visual).not.toBeNull();
            expect(mu.visual!.getPosition().distanceTo(f.storage.worldOf(slot)!)).toBeLessThan(1e-9);
          }
        }
      });
    }
  }

  it('repeats placement and FIFO order for the same seed and after reset', () => {
    const a = fixture(50, { seed: 42 }), b = fixture(50, { seed: 42 }), c = fixture(50, { seed: 73 });
    expect(signature(a)).toEqual(signature(b));
    expect(signature(a)).not.toEqual(signature(c));
    const before = signature(a);
    a.runner.reset(); a.drain();
    expect(signature(a)).toEqual(before);
    expect(a.transfer.currentLoad).toBe(6);
    expect(timed(a)).toMatchObject({ initialStock: 6, pendingRetrievals: 0, lostRetrievals: 0 });
  });

  it('does not fill when FillFromSource is empty', () => {
    const f = fixture(100, { source: false });
    expect(f.storage.model.stock()).toBe(0);
    expect(f.transfer.currentLoad).toBe(0);
    expect(timed(f).initialStock).toBe(0);
  });

  it('resolves the authored source address even when the component field was already resolved', () => {
    const f = fixture(50);
    Object.assign(f.storage, { FillFromSource: f.sourceNode });
    f.runner.reset(); f.drain();
    expect(f.storage.model.stock(0)).toBe(6);
    expect(timed(f).initialStock).toBe(6);
  });

  it('fills each claimed group once and keeps its MUs owned by its own transfer', () => {
    const f = fixture(100, { groups: [0, 1] });
    expect(f.storage.model.stock()).toBe(24);
    for (const index of [0, 1]) {
      const lane = f.lane(index);
      expect(lane.transfer.currentLoad).toBe(12);
      for (const slot of f.storage.slotsOfGroup(index)) {
        expect((f.manager.getMUByRef(f.storage.model.state.slots[slot].mu!)! as DESMU).currentComponent).toBe(lane.transfer);
      }
    }
  });

  it('keeps full storage unchanged while the outfeed is blocked, then drains its backlog', () => {
    const f = fixture(100, { blocked: true, interval: 2, columns: 3 });
    advance(f, 10);
    expect(timed(f)).toMatchObject({ initialStock: 3, pendingRetrievals: 2, lostRetrievals: 3, job: null });
    expect(f.storage.model.stock()).toBe(3);
    expect(f.sink.totalProcessed).toBe(0);
    f.self.prop.RetrievalInterval = 0;
    f.transfer.nextComponents = [f.sink]; f.sink.previousComponents = [f.transfer];
    f.transfer.onDownstreamReady(f.sink); f.drain();
    expect(timed(f).job?.kind).toBe('retrieve');
    expect(f.sink.reservedLoad).toBe(1);
    advance(f, 10 + timed(f).job!.duration + 0.001);
    const second = timed(f).job!;
    expect(second.kind).toBe('retrieve');
    advance(f, second.start + second.duration + 0.001);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 0, lostRetrievals: 3, retrieveCycles: 2 });
    expect(f.sink.totalProcessed).toBe(2);
    expect(f.sink.currentLoad).toBe(0);
    expect(f.sink.reservedLoad).toBe(0);
    expect(f.storage.model.stock()).toBe(timed(f).initialStock + timed(f).stored - timed(f).retrieved);
  });

  it('does not retrieve into a downstream capacity reservation held by another component', () => {
    const f = fixture(100, { interval: 2, columns: 3 });
    // The source is otherwise off. Promise the sink's sole capacity to it.
    f.source.nextComponents = [f.sink];
    const reservation = f.source.reserveDownstream(1);
    advance(f, 2);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 1, retrieved: 0, job: null });
    expect(f.storage.model.stock()).toBe(3);
    f.self.prop.RetrievalInterval = 0;
    reservation.rollback(); f.transfer.onDownstreamReady(f.sink); f.drain();
    expect(timed(f).job?.kind).toBe('retrieve');
    expect(f.sink.reservedLoad).toBe(1);
  });

  it('does not retrieve into an occupied outfeed component', () => {
    const f = fixture(100, { interval: 2, columns: 3 });
    f.transfer.nextComponents = [f.source];
    f.source.nextComponents = [];
    expect(f.source.acceptMU(f.runner.createMU())).toBe(true);
    advance(f, 6);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 2, lostRetrievals: 1, retrieved: 0, job: null });
    expect(f.storage.model.stock()).toBe(3);
  });

  it('keeps a retrieved MU at the outfeed if its reserved target fails during the cycle', () => {
    const f = fixture(100, { interval: 2, columns: 3 });
    advance(f, 2);
    const job = timed(f).job!;
    expect(f.sink.reservedLoad).toBe(1);
    f.self.prop.RetrievalInterval = 0;
    f.sink.setFailure(true);
    advance(f, job.start + job.duration + 0.001);
    expect(f.state().outfeed).not.toBeNull();
    expect(f.sink.totalProcessed).toBe(0);
    expect(f.sink.reservedLoad).toBe(0);
    expect(timed(f)).toMatchObject({ retrieved: 1, retrieveCycles: 1, job: null });
    f.sink.setFailure(false); f.drain();
    expect(f.state().outfeed).toBeNull();
    expect(f.sink.totalProcessed).toBe(1);
    expect(f.sink.currentLoad).toBe(0);
  });

  it('holds arrivals at a full rack and stores them after a retrieval frees a place', () => {
    const f = fixture(100, { count: 1, interval: 2, columns: 3 });
    expect(f.state().infeed).not.toBeNull();
    advance(f, 2);
    expect(timed(f).job?.kind).toBe('retrieve'); // No free store slot for a double cycle yet.
    f.self.prop.RetrievalInterval = 0;
    advance(f, 2 + timed(f).job!.duration + 0.001);
    const store = timed(f).job!;
    expect(store.kind).toBe('store');
    advance(f, store.start + store.duration + 0.001);
    expect(timed(f)).toMatchObject({ initialStock: 3, received: 1, stored: 1, retrieved: 1 });
    expect(f.storage.model.stock()).toBe(3);
    expect(f.sink.totalProcessed).toBe(1);
  });

  it('uses a seeded Random storage strategy for incoming MUs', () => {
    const a = fixture(0, { count: 3, strategy: 'Random', seed: 42 });
    const b = fixture(0, { count: 3, strategy: 'Random', seed: 42 });
    advance(a, 150); advance(b, 150);
    expect(signature(a)).toEqual(signature(b));
    expect(a.storage.model.stock()).toBe(3);
  });
});
