// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { resolve } from 'node:path';
import { storageTransferFixture } from './storage-transfer-fixture';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';
import { TIMED_STATE, type TimedTransferState } from '../../src/core/storage-locations/transfer/storage-transfer-timed';
import { eagerGraphPaths } from '../helpers/static-import-graph';
import { getSignalSlotFields } from '../../src/core/engine/rv-component-registry';
import { slotDeclared } from '../../src/core/engine/rv-slot-io';
import { cycleAtPositions, doubleCycle, singleCycleStore, singleCycleRetrieve } from '../../src/core/storage-locations/stacker-crane-time';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { getProblems } from '../../src/core/hmi/problems-store';

type Fixture = ReturnType<typeof storageTransferFixture>;
const timed = (f: Fixture) => f.self.prop[TIMED_STATE] as unknown as TimedTransferState;
function advance(f: Fixture, time: number): void {
  expect(f.manager.processAnimated(time - f.manager.currentTime)).toBeLessThan(10000);
  expect(f.manager.currentTime).toBeCloseTo(time, 8);
}
function incoming(f: Fixture): DESMU {
  const source = f.runner.liveInstances.find(i => i.adapter === f.source)!;
  const mu = source.self.spawn() as unknown as DESMU;
  expect(f.transfer.acceptMU(mu)).toBe(true);
  f.drain();
  return mu;
}
const limits = { TravelSpeed: 1000, LiftSpeed: 500, TravelAcceleration: 500, LiftAcceleration: 250, ForkTime: 1 };
function fixture(extra: Record<string, unknown> = {}, wired = true) {
  return storageTransferFixture(0, wired, [0], {
    identityFrame: true, rngVersion: 2,
    storage: { Aisles: 1, Columns: 2, FirstColumnOffset: 1000, FirstLevelOffset: 0, ColumnPitch: 3000 },
    transfer: { Mode: 'Timed', RetrievalInterval: 0, ...limits, ...extra },
  });
}
const withinOnePercent = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(expected * 0.01);

describe('StorageTransfer Timed fixed order sequence (2475 4.1 / 9.8 a)', () => {
  it('pauses after an invalid live speed edit and resumes the waiting arrival when corrected', () => {
    const f = fixture(), events = new EventEmitter<ViewerEvents>();
    Object.assign(f.host, { on: events.on.bind(events) });
    f.runner.reset(); f.drain();
    incoming(f); incoming(f);
    const job = timed(f).job!;
    const edit = (speed: number) => {
      f.transferNode.userData.realvirtual.StorageTransfer.TravelSpeed = speed;
      events.emit('component-field-changed', { nodePath: f.registry.getPathForNode(f.transferNode)!,
        componentType: 'StorageTransfer', fieldName: 'TravelSpeed' });
      expect(() => f.drain()).not.toThrow();
    };
    edit(0);
    expect(getProblems().some(p => p.code === 'storage-transfer-configuration' && p.detail?.includes('InvalidKinematics'))).toBe(true);
    // An already scheduled cycle finishes using its captured plan. No further
    // order starts while its live configuration is invalid.
    expect(() => advance(f, job.start + job.duration + 0.001)).not.toThrow();
    expect(timed(f)).toMatchObject({ stored: 1, job: null });
    expect(f.state().infeed).not.toBeNull();
    edit(1000);
    expect(timed(f).job?.kind).toBe('store');
    expect(getProblems().filter(p => p.code === 'storage-transfer-configuration')).toEqual([]);
    const resumed = timed(f).job!;
    advance(f, resumed.start + resumed.duration + 0.001);
    expect(timed(f).stored).toBe(2);
  });

  it('handles invalid live configuration at a scheduled demand without throwing', () => {
    const f = fixture({ RetrievalInterval: 2 });
    f.self.prop.TravelSpeed = 0;
    expect(() => advance(f, 2)).not.toThrow();
    expect(timed(f)).toMatchObject({ job: null, pendingRetrievals: 0, demandDue: null });
    expect(getProblems().some(p => p.detail?.includes('InvalidKinematics'))).toBe(true);
    f.self.prop.TravelSpeed = 1000;
    f.self.in(0, 'ProcessComplete'); f.drain();
    advance(f, 4);
    expect(timed(f).pendingRetrievals).toBe(1);
    expect(getProblems().filter(p => p.code === 'storage-transfer-configuration')).toEqual([]);
  });

  it('applies live edits from numbered StorageTransfer component types', () => {
    const f = fixture(), events = new EventEmitter<ViewerEvents>();
    Object.assign(f.host, { on: events.on.bind(events) });
    f.runner.reset(); f.drain();
    f.transferNode.userData.realvirtual.StorageTransfer_2 = { RetrievalInterval: 2 };
    events.emit('component-field-changed', { nodePath: f.registry.getPathForNode(f.transferNode)!,
      componentType: 'StorageTransfer_2', fieldName: 'RetrievalInterval' });
    f.drain(); advance(f, 2);
    expect(f.self.prop.RetrievalInterval).toBe(2);
    expect(timed(f).pendingRetrievals).toBe(1);
  });

  it('retrieves the next FIFO place when the oldest occupied place is reserved elsewhere', () => {
    const f = fixture();
    incoming(f);
    advance(f, timed(f).job!.duration + 0.001);
    incoming(f);
    const second = timed(f).job!;
    advance(f, second.start + second.duration + 0.001);
    const oldest = f.storage.model.locate(0, 'Fifo') as number;
    const reservation = f.storage.model.reserve(oldest, '#other-transfer');
    timed(f).pendingRetrievals = 1;
    f.self.in(0, 'ProcessComplete'); f.drain();
    expect(timed(f).job).toMatchObject({ kind: 'retrieve', retrieveSlot: oldest === 0 ? 1 : 0 });
    expect(f.storage.model.state.slots[oldest].reservation).toBe(reservation);
    const retrieve = timed(f).job!;
    advance(f, retrieve.start + retrieve.duration + 0.001);
    expect(f.sink.totalProcessed).toBe(1);
    expect(f.storage.model.stock()).toBe(1);
    expect(f.storage.model.state.slots[oldest].mu).not.toBeNull();
  });

  for (const double of [false, true]) {
    it(`stores B, then stores A and retrieves B; DoubleCycle=${double}`, () => {
      const f = fixture({ DoubleCycle: double, RetrievalInterval: 14 });
      // Prescribed places: A=(1000,0), B=(4000,0) physical mm. Reserve A
      // during the first arrival so strategy selects B; then release A.
      const reservation = f.storage.model.reserve(0, '#test-order');
      expect(typeof reservation).toBe('number');
      const b = incoming(f);
      expect(timed(f).job).toMatchObject({ kind: 'store', storeSlot: 1 });
      expect(f.storage.model.cancel(reservation as number, '#test-order')).toBeNull();
      const a = incoming(f);
      expect(f.state().infeed.id).toBe(a.id);
      expect(b.restoredPosition).toEqual([0, 0, 0]);
      advance(f, 8);
      expect(new Vector3(...b.restoredPosition!).distanceTo(f.storage.worldOf(1)!)).toBeLessThan(1e-9);
      expect(b.currentComponent).toBe(f.transfer);
      advance(f, 14);
      // T(d)=2 sqrt(d/a) for d<=v²/a=2000, otherwise d/v+v/a.
      // OB=6, OA=2sqrt(2), AB=5 seconds. Fork=1 second per pick/put.
      // First B store=2*6+2=14. Singles: B retrieve=14, A store=4sqrt(2)+2.
      // Double(A,B)=OA+AB+BO+4=2sqrt(2)+15.
      const storeA = 4 * Math.sqrt(2) + 2, retrieveB = 14, doubleAB = 2 * Math.sqrt(2) + 15;
      const expected = double ? doubleAB : retrieveB + storeA;
      withinOnePercent(timed(f).totalCycleTime, 14);
      expect(timed(f).job).toMatchObject(double
        ? { kind: 'double', storeSlot: 0, retrieveSlot: 1 }
        : { kind: 'retrieve', retrieveSlot: 1 });
      withinOnePercent(timed(f).job!.duration, double ? doubleAB : retrieveB);
      expect(f.sink.reservedLoad).toBe(1); // Before any retrieval booking/movement.
      f.self.prop.RetrievalInterval = 0; // The fixed sequence contains exactly one request.
      advance(f, 14 + expected - 0.001);
      expect(f.storage.model.stock()).toBe(1);
      // F14 counts completed cycles: the pending store/double cycle is still running.
      expect(timed(f)).toMatchObject({ storeCycles: 1, retrieveCycles: double ? 0 : 1, doubleCycles: 0 });
      advance(f, 14 + expected + 0.001);
      expect(timed(f)).toMatchObject({ storeCycles: double ? 1 : 2, retrieveCycles: double ? 0 : 1,
        doubleCycles: double ? 1 : 0, stored: 2, retrieved: 1, pendingRetrievals: 0 });
      withinOnePercent(timed(f).totalCycleTime, 14 + expected);
      withinOnePercent(timed(f).meanCycleTime, (14 + expected) / (double ? 2 : 3));
      expect(f.sink.totalProcessed).toBe(1);
      expect(f.storage.model.stock()).toBe(timed(f).initialStock + timed(f).stored - timed(f).retrieved);
      expect(f.storage.model.slotOf({ id: a.id, gen: a.generation })).toBe(0);
      expect(new Vector3(...a.restoredPosition!).distanceTo(f.storage.worldOf(0)!)).toBeLessThan(1e-9);
    });
  }

  it('selects nearest by physical travel time, reads live kinematics and honors place reservations', () => {
    const f = storageTransferFixture(0, true, [0], { rngVersion: 2,
      storage: { Columns: 3 }, transfer: { Mode: 'Timed', ...limits } });
    const expected = f.storage.slotsOfGroup(0).map(slot => {
      const p = f.storage.poseOf(slot, f.transferNode)!;
      const axis = (d: number, v: number, a: number) => Math.abs(d) <= v * v / a
        ? 2 * Math.sqrt(Math.abs(d) / a) : Math.abs(d) / v + v / a;
      return { slot, time: Math.max(axis(p.x, 1000, 500), axis(p.y, 500, 250)) };
    }).sort((a, b) => a.time - b.time || a.slot - b.slot);
    f.self.prop.ForkTime = 2;
    incoming(f);
    expect(timed(f).job?.storeSlot).toBe(expected[0].slot);
    withinOnePercent(timed(f).job!.duration, 2 * expected[0].time + 4);
    expect(f.storage.model.state.slots[expected[0].slot].owner).toBe('#transfer');
    expect(f.storage.model.occupy(expected[0].slot, { id: 9999, gen: 0 })).toBe('SlotReserved');
  });

  it('serves only SignalStock, ignoring even malformed External slot references', () => {
    const f = fixture({}, false);
    f.transferNode.userData.realvirtual.StorageTransfer.SignalTakeRequest = { address: '#missing' };
    f.runner.reset(); f.drain();
    for (const slot of getSignalSlotFields('StorageTransfer')) {
      expect(slotDeclared(f.transferNode, slot.field) !== null).toBe(slot.field === 'SignalStock');
    }
    f.set('TakeRequest', true); f.set('RetrieveRequest', true);
    incoming(f); advance(f, 8);
    expect(f.get('Stock')).toBe(1);
    expect(timed(f).retrieved).toBe(0);
    expect(f.state().handshake.take.phase).toBe('idle');
    f.runner.dispose();
    expect(f.reapply.size).toBe(0);
    expect(slotDeclared(f.transferNode, 'SignalStock')).toBeNull();
  });

  it('disables interval retrieval at zero and counts bounded backlog/loss on empty storage', () => {
    const f = fixture({ RetrievalInterval: 0, MaxPendingRetrievals: 2 });
    advance(f, 10);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 0, lostRetrievals: 0, job: null });
    f.self.prop.RetrievalInterval = 2;
    f.self.in(0, 'ProcessComplete'); f.drain();
    advance(f, 20);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 2, lostRetrievals: 3, job: null });
    expect(f.storage.model.stock()).toBe(0);
  });

  it('counts every request as lost when MaxPendingRetrievals is zero', () => {
    const f = fixture({ RetrievalInterval: 2, MaxPendingRetrievals: 0 });
    advance(f, 10);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 0, lostRetrievals: 5, job: null });
  });

  it('wakes a waiting arrival when a place reservation is cancelled', () => {
    const f = fixture();
    const a = f.storage.model.reserve(0, '#script'), b = f.storage.model.reserve(1, '#script');
    incoming(f);
    expect(timed(f).job).toBeNull();
    expect(f.storage.model.cancel(a as number, '#script')).toBeNull(); f.drain();
    expect(timed(f).job).toMatchObject({ kind: 'store', storeSlot: 0 });
    expect(f.storage.model.state.slots[1].reservation).toBe(b);
  });

  it('applies interval edits immediately, including turning retrieval on from zero', () => {
    const f = fixture(), events = new EventEmitter<ViewerEvents>();
    Object.assign(f.host, { on: events.on.bind(events) });
    f.runner.reset(); f.drain();
    const edit = (value: number) => {
      f.transferNode.userData.realvirtual.StorageTransfer.RetrievalInterval = value;
      events.emit('component-field-changed', { nodePath: f.registry.getPathForNode(f.transferNode)!,
        componentType: 'StorageTransfer', fieldName: 'RetrievalInterval' });
      f.drain();
    };
    edit(2); advance(f, 2);
    expect(timed(f).pendingRetrievals).toBe(1);
    edit(0); advance(f, 10);
    expect(timed(f)).toMatchObject({ pendingRetrievals: 1, lostRetrievals: 0 });
  });

  it('uses exactly the existing single/double crane plans for grid positions', () => {
    const geo = { columns: 2, levels: 2, columnPitch: 3000, levelPitch: 1000, firstColumnOffset: 1000,
      firstLevelOffset: 0, handover: { x: 0, z: 0 }, travel: { speed: 1000, acceleration: 500 },
      lift: { speed: 500, acceleration: 250 }, forkTime: 1 };
    const a = { x: 1000, z: 0 }, b = { x: 4000, z: 1000 };
    expect(cycleAtPositions(a, null, geo)).toEqual(singleCycleStore({ column: 0, level: 0 }, geo));
    expect(cycleAtPositions(null, b, geo)).toEqual(singleCycleRetrieve({ column: 1, level: 1 }, geo));
    expect(cycleAtPositions(a, b, geo)).toEqual(doubleCycle({ column: 0, level: 0 }, { column: 1, level: 1 }, geo));
  });

  it('loads the Timed body only through DES, with no storage or cold-start value import', () => {
    for (const entry of ['src/main.ts', 'src/features/storage.body.ts']) {
      expect(eagerGraphPaths(resolve(entry)).some(p => p.endsWith('/transfer/storage-transfer-timed.ts'))).toBe(false);
    }
    expect(eagerGraphPaths(resolve('src/features/des.body.ts')).some(p => p.endsWith('/transfer/storage-transfer-timed.ts'))).toBe(true);
  });
});
