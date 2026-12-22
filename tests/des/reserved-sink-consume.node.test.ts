// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RVMovingUnit } from '../../src/core/engine/rv-mu';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { MU } from '../../src/core/material-flow/material-flow-self';
import { _resetDesHookCache } from '../../src/plugins/des/des-hook-adapter';
import { IndexingConveyor } from '../../src/plugins/des/material-flow/IndexingConveyor';
import { RobotHandling } from '../../src/plugins/des/material-flow/RobotHandling';
import type { MaterialFlowAdapter } from '../../src/plugins/des/material-flow-adapter';
import { loadMUOnCarrier } from '../../src/plugins/des/rv-des-component';
import { resetDESMUCounter, type DESMU } from '../../src/plugins/des/rv-des-mu';
import { flow, transferFixture } from './phase2-transfer-fixture';
import { storageTransferFixture } from './storage-transfer-fixture';
import { reservations } from './snapshot-test-utils';
import { TIMED_STATE, type TimedTransferState } from '../../src/core/storage-locations/transfer/storage-transfer-timed';

type Fixture = ReturnType<typeof transferFixture>;

function observe(f: Pick<Fixture, 'runner' | 'manager'>, sink: MaterialFlowAdapter) {
  const consumed: DESMU[] = [];
  const reservedAtConsumption: number[] = [];
  const retired: DESMU[] = [];
  const disposed: Array<DESMU['visual']> = [];
  const visualsAtConsumption: Array<DESMU['visual']> = [];
  const retireMU = vi.spyOn(f.manager, 'retireMU');
  const onRetired = f.manager.onMURetired;
  f.manager.onMURetired = mu => {
    retired.push(mu as DESMU);
    onRetired?.(mu);
  };
  f.runner.registerMuVisualFactory('sink-regression',
    () => new RVMovingUnit(new Object3D(), 'sink-regression'),
    visual => { disposed.push(visual); visual.dispose(); });
  const retire = sink.onMUConsumed!;
  // Preserve the runner's retirement callback.
  sink.onMUConsumed = mu => {
    consumed.push(mu);
    reservedAtConsumption.push(sink.reservedLoad);
    visualsAtConsumption.push(mu.visual);
    retire(mu);
  };
  return { consumed, reservedAtConsumption, retired, retireMU, disposed, visualsAtConsumption };
}

function indexing() {
  const f = transferFixture([
    { type: IndexingConveyor as unknown as MaterialFlowDefinition,
      props: { slotCount: 1, pitch: 1000, speed: 1000, dwellTime: 0, reportFreeAt: 1 } },
    { type: 'Sink' },
  ]);
  const [upstream, sink] = f.parts;
  return { ...f, upstream, sink, ...observe(f, sink) };
}

function assertConsumed(
  f: Pick<Fixture, 'manager'>, sink: MaterialFlowAdapter, mus: DESMU[], observed: ReturnType<typeof observe>,
) {
  const { consumed, retired, disposed, visualsAtConsumption } = observed;
  expect(sink.totalProcessed).toBe(mus.length);
  expect(consumed).toHaveLength(mus.length);
  expect(new Set(consumed).size).toBe(mus.length);
  expect(new Set(consumed)).toEqual(new Set(mus));
  expect(retired).toEqual(consumed);
  expect(observed.retireMU.mock.calls.map(([mu]) => mu)).toEqual(consumed);
  expect(disposed).toHaveLength(mus.length);
  expect(new Set(disposed).size).toBe(mus.length);
  expect(disposed).toEqual(visualsAtConsumption);
  expect(sink.heldMUs).toEqual([]);
  expect(sink.currentLoad).toBe(0);
  expect(sink.reservedLoad).toBe(0);
  expect(f.manager.activeReservationCount).toBe(0);
  for (const mu of mus) {
    expect(mu.prop.consumed).toBe(true);
    expect(mu.retired).toBe(true);
    expect(mu.currentComponent).toBeNull();
    expect(mu.parentMU).toBeNull();
    expect(mu.visual).toBeNull();
    expect(f.manager.getMUByRef({ id: mu.id, gen: mu.generation })).toBeNull();
  }
  expect(sink.toSnapshot()).toMatchObject({ currentLoad: 0, totalProcessed: mus.length, muIds: [] });
}

beforeEach(() => {
  _resetDesHookCache();
  resetDESMUCounter();
});

describe('reserved sink cancellation and competing holders', () => {
  function holders() {
    const sender = flow({ capacity: () => 10, des: { onAccept: () => true } });
    const f = transferFixture([{ type: sender }, { type: sender }, { type: 'Sink' }]);
    const [first, second, sink] = f.parts;
    first.nextComponents = [sink];
    sink.previousComponents = [first, second];
    expect(sink.MaxCapacity).toBe(1);
    return { ...f, first, second, sink, observed: observe(f, sink) };
  }

  it('a released reservation consumes nothing and leaves no reserved load', () => {
    const f = holders();
    const mu = f.runner.createMU('sink-regression');
    expect(f.first.acceptMU(mu)).toBe(true);
    const reservation = f.first.self.reserveDownstream(1);
    expect(f.sink.reservedLoad).toBe(1);
    reservation.rollback();
    reservation.rollback();
    expect(reservation.commitMany([mu as unknown as MU])).toBe(false);
    f.manager.flushRetirements();
    expect(f.sink.reservedLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(0);
    expect(f.sink.heldMUs).toEqual([]);
    expect(f.sink.currentLoad).toBe(0);
    expect(f.sink.totalProcessed).toBe(0);
    expect(f.first.heldMUs).toEqual([mu]);
    expect(f.first.totalProcessed).toBe(0);
    expect(mu.retired).toBe(false);
    expect(mu.prop.consumed).not.toBe(true);
    expect(mu.visual).not.toBeNull();
    expect(f.observed.consumed).toEqual([]);
    expect(f.observed.retired).toEqual([]);
    expect(f.observed.retireMU).not.toHaveBeenCalled();
    expect(f.observed.disposed).toEqual([]);
  });

  it('a failed target cancels its reservation without consuming or counting output', () => {
    const f = holders();
    const mu = f.runner.createMU('sink-regression');
    expect(f.first.acceptMU(mu)).toBe(true);
    const reservation = f.first.self.reserveDownstream(1);
    f.sink.setFailure(true);
    expect(reservation.commitMany([mu as unknown as MU])).toBe(false);
    f.manager.flushRetirements();
    expect(f.sink.reservedLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(0);
    expect(f.sink.currentLoad).toBe(0);
    expect(f.sink.heldMUs).toEqual([]);
    expect(f.sink.totalProcessed).toBe(0);
    expect(f.first.heldMUs).toEqual([mu]);
    expect(f.first.totalProcessed).toBe(0);
    expect(mu.retired).toBe(false);
    expect(mu.prop.consumed).not.toBe(true);
    expect(mu.visual).not.toBeNull();
    expect(f.observed.consumed).toEqual([]);
    expect(f.observed.retired).toEqual([]);
    expect(f.observed.retireMU).not.toHaveBeenCalled();
    expect(f.observed.disposed).toEqual([]);
  });

  function indexingHolders(firstSpeed = 1000) {
    const conveyor = (speed: number) => ({
      type: IndexingConveyor as unknown as MaterialFlowDefinition,
      props: { slotCount: 1, pitch: 1000, speed, dwellTime: 0, reportFreeAt: 1 },
    });
    const f = transferFixture([conveyor(firstSpeed), conveyor(1000), { type: 'Sink' }]);
    const [first, second, sink] = f.parts;
    first.nextComponents = [sink];
    sink.previousComponents = [first, second];
    expect(sink.MaxCapacity).toBe(1);
    return { ...f, first, second, sink, observed: observe(f, sink) };
  }

  it('wakes a blocked indexing conveyor when the first holder commits into a default sink', () => {
    const f = indexingHolders();
    const a = f.runner.createMU('sink-regression');
    const b = f.runner.createMU('sink-regression');
    expect(f.first.acceptMU(a)).toBe(true);
    const firstId = f.first.self.prop.exitReservationId as number;
    const first = f.first.self.reservation(firstId)!;
    expect(f.second.acceptMU(b)).toBe(true);
    expect(f.second.self.state).toBe('Blocked');
    expect(f.second.self.prop.exitReservationId).toBeNull();
    expect(() => f.second.self.reserveDownstream(1)).toThrow(/downstream capacity unavailable/);
    expect(f.sink.reservedLoad).toBe(1);
    expect(f.manager.activeReservationCount).toBe(1);
    expect(f.manager.queuedEventCount).toBe(1);
    expect(f.observed.consumed).toEqual([]);

    f.advance(1); // Only A's index completes; its consumption wakes B synchronously.
    expect(first.commitMany([a as unknown as MU])).toBe(false);
    expect(first.record.state).toBe('committed');
    expect(f.second.self.state).toBe('Indexing');
    expect(f.manager.getReservation(f.second.self.prop.exitReservationId as number))
      .toMatchObject({ holderId: f.second.path, targetId: f.sink.path, n: 1, state: 'reserved' });
    expect(f.sink.reservedLoad).toBe(1);
    expect(f.observed.consumed).toEqual([a]);
    f.advance(2);
    assertConsumed(f, f.sink, [a, b], f.observed);
    // B reserves during A's release, before A's consumption callback.
    expect(f.observed.reservedAtConsumption).toEqual([1, 0]);
    expect(f.first.totalProcessed).toBe(1);
    expect(f.second.totalProcessed).toBe(1);
    expect(f.manager.liveMuCount).toBe(0);
  });

  it('wakes a blocked indexing conveyor on rollback without an unrelated event', () => {
    const f = indexingHolders(100); // A's original completion remains far away at t=10.
    const a = f.runner.createMU('sink-regression');
    const b = f.runner.createMU('sink-regression');
    expect(f.first.acceptMU(a)).toBe(true);
    const reservation = f.first.self.reservation(f.first.self.prop.exitReservationId as number)!;
    expect(f.second.acceptMU(b)).toBe(true);
    expect(f.second.self.state).toBe('Blocked');
    expect(f.second.self.prop.exitReservationId).toBeNull();
    expect(f.sink.reservedLoad).toBe(1);
    expect(f.manager.activeReservationCount).toBe(1);
    expect(f.manager.queuedEventCount).toBe(1);

    reservation.rollback();
    expect(reservation.record.state).toBe('rolledback');
    expect(f.manager.currentTime).toBe(0);
    expect(f.second.self.state).toBe('Indexing');
    expect(f.manager.getReservation(f.second.self.prop.exitReservationId as number))
      .toMatchObject({ holderId: f.second.path, targetId: f.sink.path, n: 1, state: 'reserved' });
    expect(f.sink.reservedLoad).toBe(1);
    expect(f.manager.activeReservationCount).toBe(1);
    expect(f.manager.queuedEventCount).toBe(2);
    expect(f.observed.consumed).toEqual([]);

    f.advance(1); // B's own completion is the first event after rollback.
    assertConsumed(f, f.sink, [b], f.observed);
    expect(f.observed.reservedAtConsumption).toEqual([0]);
    expect(f.first.heldMUs).toEqual([a]);
    expect(f.first.totalProcessed).toBe(0);
    expect(f.second.totalProcessed).toBe(1);
    expect(a.retired).toBe(false);
    expect(f.manager.liveMuCount).toBe(1);
    expect(f.manager.queuedEventCount).toBe(1);
  });

  it('wakes other holders after the last promise of the rolling-back holder is released', () => {
    const sender = flow({ des: { onAccept: () => true } });
    const f = transferFixture([{ type: sender }, { type: sender },
      { type: IndexingConveyor as unknown as MaterialFlowDefinition,
        props: { slotCount: 1, pitch: 1000, speed: 1000 } }, { type: 'Sink' }]);
    const [first, other, blocked, sink] = f.parts;
    first.nextComponents = other.nextComponents = [sink];
    sink.previousComponents = [first, other, blocked];
    sink.MaxCapacity = 4;
    const firstPromise = first.self.reserveDownstream(1);
    const lastPromise = first.self.reserveDownstream(2);
    const otherPromise = other.self.reserveDownstream(1);
    const mu = f.runner.createMU();
    expect(blocked.acceptMU(mu)).toBe(true);
    expect(blocked.self.state).toBe('Blocked');
    expect(f.manager.queuedEventCount).toBe(0);

    firstPromise.rollback();
    expect(sink.reservedLoad).toBe(3);
    expect(blocked.self.state).toBe('Blocked');
    expect(f.manager.queuedEventCount).toBe(0);
    lastPromise.rollback();
    expect(otherPromise.record.state).toBe('reserved');
    expect(blocked.self.state).toBe('Indexing');
    expect(sink.reservedLoad).toBe(2); // The other holder and the newly woken conveyor.
    expect(f.manager.activeReservationCount).toBe(2);
    f.advance(1);
    expect(mu.retired).toBe(true);
    expect(sink.totalProcessed).toBe(1);
    expect(sink.reservedLoad).toBe(1);
    otherPromise.rollback();
    expect(sink.reservedLoad).toBe(0);
  });

  it('keeps plain transfers unlimited while another holder has an open sink reservation', () => {
    const f = holders();
    const a = f.runner.createMU('sink-regression');
    const b = f.runner.createMU('sink-regression');
    expect(f.first.acceptMU(a)).toBe(true);
    expect(f.second.acceptMU(b)).toBe(true);
    const reservation = f.first.self.reserveDownstream(1);
    expect(f.sink.canAccept(b)).toBe(true);
    expect(f.second.self.downstreamFreeCapacity()).toBe(Infinity);
    expect(f.second.self.transfer(b as unknown as MU)).toBe('moved');
    expect(f.sink.reservedLoad).toBe(1);
    expect(reservation.commitMany([a as unknown as MU])).toBe(true);
    f.manager.flushRetirements();
    assertConsumed(f, f.sink, [a, b], f.observed);
    expect(f.observed.consumed).toEqual([b, a]);
    expect(f.observed.reservedAtConsumption).toEqual([1, 0]);
    expect(f.first.totalProcessed).toBe(1);
    expect(f.second.totalProcessed).toBe(1);
  });

  it('restores a legacy retained sink MU literally and returns to that load after a new batch', () => {
    const f = holders();
    // Reproduce the old committed-sink state without invoking the fixed path.
    const legacy = f.runner.createMU();
    legacy.prop.consumed = true;
    legacy.currentComponent = f.sink;
    f.sink.restoreMURefs([legacy]);
    // Method spies are test wiring, not declared manager snapshot state.
    f.observed.retireMU.mockRestore();
    const saved = JSON.parse(f.runner.snapshotJson());
    const onConsumed = vi.fn(f.sink.onMUConsumed!);
    f.sink.onMUConsumed = onConsumed;
    f.runner.restoreFull(saved);
    expect(onConsumed).not.toHaveBeenCalled();
    const retained = f.sink.heldMUs[0];
    expect(retained).toMatchObject({ id: legacy.id, generation: legacy.generation, retired: false });
    expect(retained.currentComponent).toBe(f.sink);
    expect(f.sink.currentLoad).toBe(1);
    expect(f.sink.totalProcessed).toBe(0);

    // The restored load does not prevent a new, larger reserved delivery.
    const observed = observe(f, f.sink);
    observed.retireMU.mockClear();
    const mus = Array.from({ length: 3 }, () => f.runner.createMU('sink-regression'));
    for (const mu of mus) expect(f.first.acceptMU(mu)).toBe(true);
    const reservation = f.first.self.reserveDownstream(3);
    expect(f.sink.reservedLoad).toBe(3);
    expect(reservation.commitMany(mus as unknown as MU[])).toBe(true);
    f.manager.flushRetirements();
    expect(f.sink.heldMUs).toEqual([retained]);
    expect(f.sink.currentLoad).toBe(1);
    expect(f.sink.totalProcessed).toBe(3);
    expect(f.first.totalProcessed).toBe(3);
    expect(f.sink.reservedLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(0);
    expect(observed.consumed).toEqual(mus);
    expect(observed.reservedAtConsumption).toEqual([0, 0, 0]);
    expect(observed.retired).toEqual(mus);
    expect(observed.retireMU.mock.calls.map(([mu]) => mu)).toEqual(mus);
    expect(observed.disposed).toHaveLength(3);
    expect(mus.every(mu => mu.retired && mu.visual === null && mu.currentComponent === null)).toBe(true);
    expect(retained.retired).toBe(false);
    expect(f.manager.liveMuCount).toBe(1);
  });
});

it('StorageTransfer Timed retrieves into a sink and consumes each MU exactly once', () => {
  const f = storageTransferFixture(0, true, [0], {
    identityFrame: true,
    storage: { Aisles: 1, Columns: 3 },
    transfer: { Mode: 'Timed', RetrievalInterval: 0, MaxPendingRetrievals: 3,
      TravelSpeed: 1000, LiftSpeed: 500, TravelAcceleration: 500, LiftAcceleration: 250, ForkTime: 1 },
  });
  const observed = observe(f, f.sink);
  const timed = () => f.self.prop[TIMED_STATE] as unknown as TimedTransferState;
  const finishJob = () => {
    const job = timed().job!;
    expect(job).not.toBeNull();
    expect(f.manager.processAnimated(job.start + job.duration + 0.001 - f.manager.currentTime)).toBeLessThan(10000);
  };
  const mus = Array.from({ length: 3 }, () => {
    const mu = f.runner.createMU('sink-regression');
    expect(f.transfer.acceptMU(mu)).toBe(true);
    f.drain();
    expect(timed().job?.kind).toBe('store');
    finishJob();
    return mu;
  });
  expect(f.storage.model.stock()).toBe(3);
  timed().pendingRetrievals = 3;
  f.self.in(0, 'ProcessComplete'); f.drain();
  for (let i = 0; i < 3; i++) {
    expect(timed().job?.kind).toBe('retrieve');
    expect(f.sink.MaxCapacity).toBe(1);
    expect(f.sink.reservedLoad).toBe(1);
    finishJob();
  }
  assertConsumed(f, f.sink, mus, observed);
  expect(observed.reservedAtConsumption).toEqual([0, 0, 0]);
  expect(f.transfer.totalProcessed).toBe(3);
  expect(f.transfer.currentLoad).toBe(0);
  expect(f.storage.model.stock()).toBe(0);
  expect(timed()).toMatchObject({ retrieved: 3, retrieveCycles: 3, pendingRetrievals: 0, job: null });
  expect(f.manager.liveMuCount).toBe(0);
});

describe('reserved IndexingConveyor exit into Sink', () => {
  let f: ReturnType<typeof indexing>;
  let mus: DESMU[];

  beforeEach(() => {
    f = indexing();
    mus = [];
    for (let i = 0; i < 3; i++) {
      const mu = f.runner.createMU('sink-regression');
      mus.push(mu);
      expect(f.upstream.acceptMU(mu)).toBe(true);
      expect(f.sink.reservedLoad).toBe(1);
      f.advance(i + 1);
      expect(f.upstream.currentLoad).toBe(0);
      expect(f.sink.reservedLoad).toBe(0);
    }
    expect(f.upstream.totalProcessed).toBe(3);
  });

  it('consumes all N reserved exits, counts throughput and retires every MU', () => {
    assertConsumed(f, f.sink, mus, f);
    expect(f.reservedAtConsumption).toEqual([0, 0, 0]);
    expect(f.manager.liveMuCount).toBe(0);
  });
});

describe('RobotHandling reserved child batch into Sink', () => {
  let f: Fixture;
  let robot: MaterialFlowAdapter;
  let sink: MaterialFlowAdapter;
  let carrier: DESMU;
  let children: DESMU[];
  let observed: ReturnType<typeof observe>;

  beforeEach(() => {
    f = transferFixture([
      { type: RobotHandling as unknown as MaterialFlowDefinition,
        props: { mode: 'unload', batchSize: 3, timePerPick: 0, timePerCycle: 1,
          pickFilter: 'part', removeEmptyCarriers: false, maxWaitTime: 0 } },
      { type: 'Sink' },
    ]);
    [robot, sink] = f.parts;
    observed = observe(f, sink);
    carrier = f.runner.createMU();
    carrier.carrierType = 'blister';
    carrier.carrierCapacity = 3;
    children = Array.from({ length: 3 }, () => {
      const mu = f.runner.createMU('sink-regression');
      mu.carrierType = 'part';
      expect(loadMUOnCarrier(carrier, mu, f.manager)).toBe(true);
      return mu;
    });
    expect(robot.acceptMU(carrier)).toBe(true);
    expect(robot.self.prop.cycle).toMatchObject({ n: 3 });
    expect(sink.reservedLoad).toBe(3);
  });

  function finishCycle() {
    f.advance(1);
    expect(robot.totalProcessed).toBe(3);
    expect(carrier.childMUs).toEqual([]);
    // Unloading children leaves their empty source carrier at the robot.
    expect(robot.heldMUs).toEqual([carrier]);
    expect(carrier.currentComponent).toBe(robot);
    expect(carrier.retired).toBe(false);
  }

  it('consumes every child exactly once and retains the empty source carrier', () => {
    finishCycle();
    assertConsumed(f, sink, children, observed);
    expect(observed.consumed).toEqual([...children].reverse());
    expect(observed.reservedAtConsumption).toEqual([0, 0, 0]);
    expect(f.manager.liveMuCount).toBe(1);
  });

  it('accepts three children in one reservation into a default-capacity sink', () => {
    expect(sink.MaxCapacity).toBe(1);
    expect(sink.currentLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(1);
    const id = (robot.self.prop.cycle as unknown as { reservationId: number }).reservationId;
    expect(f.manager.getReservation(id)).toMatchObject({ n: 3, state: 'reserved' });
    expect(observed.consumed).toEqual([]);
    expect(carrier.childMUs).toHaveLength(3);
    finishCycle();
    assertConsumed(f, sink, children, observed);
    expect(observed.reservedAtConsumption).toEqual([0, 0, 0]);
    expect(observed.consumed).toEqual([...children].reverse());
    expect(f.manager.liveMuCount).toBe(1);
  });
});

describe('reserved Sink over 500 arrivals', () => {
  let f: ReturnType<typeof indexing>;
  let refused: number;
  let blocked: number;
  let peakLoad: number;

  beforeEach(() => {
    f = indexing();
    expect(f.sink.MaxCapacity).toBe(1);
    refused = blocked = peakLoad = 0;
    for (let i = 0; i < 500; i++) {
      const mu = f.runner.createMU('sink-regression');
      if (!f.upstream.acceptMU(mu)) refused++;
      f.advance(i + 1);
      if (f.upstream.self.state === 'Blocked') blocked++;
      peakLoad = Math.max(peakLoad, f.sink.currentLoad);
    }
  });

  it('keeps sink load at zero and never blocks or refuses upstream arrivals', () => {
    expect({ refused, blocked, peakLoad }).toEqual({ refused: 0, blocked: 0, peakLoad: 0 });
    expect(f.upstream.totalProcessed).toBe(500);
    expect(f.sink.totalProcessed).toBe(500);
    expect(f.consumed).toHaveLength(500);
    expect(new Set(f.consumed).size).toBe(500);
    expect(f.consumed.every(mu => mu.retired)).toBe(true);
    expect(f.retired).toEqual(f.consumed);
    expect(f.disposed).toHaveLength(500);
    expect(new Set(f.disposed).size).toBe(500);
    expect(f.reservedAtConsumption).toEqual(Array(500).fill(0));
    expect(f.sink.heldMUs).toEqual([]);
    expect(f.sink.reservedLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(0);
    expect(f.manager.liveMuCount).toBe(0);
  });
});

describe('plain transfer and reservation Sink parity', () => {
  let plain: Fixture;
  let reserved: Fixture;
  let plainMUs: DESMU[];
  let reservedMUs: DESMU[];
  let plainObserved: ReturnType<typeof observe>;
  let reservedObserved: ReturnType<typeof observe>;

  beforeEach(() => {
    const sender = flow({ des: { onAccept: () => true } });
    const exercise = (useReservation: boolean) => {
      const f = transferFixture([{ type: sender }, { type: 'Sink' }]);
      const [source, sink] = f.parts;
      const observed = observe(f, sink);
      const mus: DESMU[] = [];
      for (let i = 0; i < 3; i++) {
        const mu = f.runner.createMU('sink-regression');
        mus.push(mu);
        expect(source.acceptMU(mu)).toBe(true);
        if (useReservation) {
          const reservation = source.self.reserveDownstream(1);
          expect(sink.reservedLoad).toBe(1);
          expect(reservation.commitMany([mu as unknown as MU])).toBe(true);
        } else {
          expect(source.self.transfer(mu as unknown as MU)).toBe('moved');
        }
        // Both handovers happen outside event dispatch in this small model.
        f.manager.flushRetirements();
        f.advance(i + 1);
        expect(source.currentLoad).toBe(0);
      }
      expect(source.totalProcessed).toBe(3);
      return { f, mus, observed };
    };
    const a = exercise(false);
    plain = a.f; plainMUs = a.mus; plainObserved = a.observed;
    assertConsumed(plain, plain.parts[1], plainMUs, plainObserved);
    const b = exercise(true);
    reserved = b.f; reservedMUs = b.mus; reservedObserved = b.observed;
  });

  it('ends the same model with identical sink throughput, load and live MU count', () => {
    assertConsumed(reserved, reserved.parts[1], reservedMUs, reservedObserved);
    expect(reservedObserved.reservedAtConsumption).toEqual([0, 0, 0]);
    const stats = (f: Fixture) => ({
      processed: f.parts[1].totalProcessed,
      load: f.parts[1].currentLoad,
      reserved: f.parts[1].reservedLoad,
      live: f.manager.liveMuCount,
      outputPerHour: f.parts[1].getStatistics().outputPerHour,
    });
    expect(stats(reserved)).toEqual(stats(plain));
  });
});

it('matches plain sink accounting and recursive retirement for a reserved loaded carrier', () => {
  const sender = flow({ des: { onAccept: () => true } });
  const exercise = (useReservation: boolean) => {
    const f = transferFixture([{ type: sender }, { type: 'Sink' }]);
    const [source, sink] = f.parts;
    const observed = observe(f, sink);
    const carrier = f.runner.createMU('sink-regression');
    carrier.carrierCapacity = 3;
    const children = Array.from({ length: 3 }, () => {
      const child = f.runner.createMU('sink-regression');
      expect(loadMUOnCarrier(carrier, child, f.manager)).toBe(true);
      return child;
    });
    const all = [carrier, ...children];
    const visuals = all.map(mu => mu.visual);
    expect(source.acceptMU(carrier)).toBe(true);
    if (useReservation) {
      const reservation = source.self.reserveDownstream(1);
      expect(reservation.commitMany([carrier as unknown as MU])).toBe(true);
      expect(reservation.commitMany([carrier as unknown as MU])).toBe(false);
    } else {
      expect(source.self.transfer(carrier as unknown as MU)).toBe('moved');
    }
    f.manager.flushRetirements();
    f.manager.flushRetirements();
    // Throughput and consumption callbacks count the arriving carrier once;
    // the manager recursively retires its children before retiring the carrier.
    expect(sink.totalProcessed).toBe(1);
    expect(source.totalProcessed).toBe(1);
    expect(observed.consumed).toEqual([carrier]);
    expect(observed.reservedAtConsumption).toEqual([0]);
    expect(observed.retireMU.mock.calls.map(([mu]) => mu)).toEqual([carrier]);
    expect(observed.retired).toEqual([...children, carrier]);
    expect(new Set(observed.retired).size).toBe(4);
    expect(observed.disposed).toEqual([...visuals.slice(1), visuals[0]]);
    expect(new Set(observed.disposed).size).toBe(4);
    expect(carrier.prop.consumed).toBe(true);
    expect(carrier.childMUs).toEqual([]);
    expect(source.heldMUs).toEqual([]);
    expect(sink.heldMUs).toEqual([]);
    expect(sink.currentLoad).toBe(0);
    expect(sink.reservedLoad).toBe(0);
    expect(f.manager.activeReservationCount).toBe(0);
    expect(f.manager.liveMuCount).toBe(0);
    for (const mu of all) {
      expect(mu.retired).toBe(true);
      expect(mu.parentMU).toBeNull();
      expect(mu.currentComponent).toBeNull();
      expect(mu.visual).toBeNull();
      expect(f.manager.getMUByRef({ id: mu.id, gen: mu.generation })).toBeNull();
    }
    return {
      statistics: sink.getStatistics(),
      consumed: observed.consumed.map(mu => all.indexOf(mu)),
      retired: observed.retired.map(mu => all.indexOf(mu)),
      disposed: observed.disposed.map(visual => visuals.indexOf(visual)),
    };
  };
  const plain = exercise(false);
  const reserved = exercise(true);
  expect(reserved).toEqual(plain);
});

it('restores an open sink reservation and consumes its batch once with live-path accounting', () => {
  const sender = flow({ capacity: () => 3, des: { onAccept: () => true } });
  const build = () => {
    const f = transferFixture([{ type: sender }, { type: 'Sink' }]);
    const [source, sink] = f.parts;
    return { ...f, source, sink, observed: observe(f, sink) };
  };
  const live = build();
  const mus = Array.from({ length: 3 }, () => live.runner.createMU('sink-regression'));
  for (const mu of mus) expect(live.source.acceptMU(mu)).toBe(true);
  const promise = live.source.self.reserveDownstream(3);
  expect(live.sink.reservedLoad).toBe(3);
  // A method spy is instrumentation, not declared snapshot state.
  live.observed.retireMU.mockRestore();
  const saved = JSON.parse(JSON.stringify(live.runner.fullSnapshot()));
  expect(reservations(saved)).toMatchObject([{ id: promise.record.id, n: 3, state: 'reserved' }]);
  expect(live.observed.consumed).toEqual([]);

  live.observed.retireMU = vi.spyOn(live.manager, 'retireMU');
  expect(promise.commitMany(mus as unknown as MU[])).toBe(true);
  live.manager.flushRetirements();
  assertConsumed(live, live.sink, mus, live.observed);

  const restored = build();
  restored.observed.retireMU.mockRestore();
  restored.runner.restoreFull(saved);
  restored.observed.retireMU = vi.spyOn(restored.manager, 'retireMU');
  expect(restored.observed.consumed).toEqual([]);
  expect(restored.observed.retired).toEqual([]);
  expect(restored.observed.disposed).toEqual([]);
  expect(restored.sink.totalProcessed).toBe(0);
  expect(restored.sink.currentLoad).toBe(0);
  expect(restored.sink.reservedLoad).toBe(3);
  expect(restored.manager.activeReservationCount).toBe(1);
  const restoredMUs = mus.map(mu => restored.manager.getMUByRef({ id: mu.id, gen: mu.generation }) as DESMU);
  expect(restored.source.heldMUs).toEqual(restoredMUs);
  const restoredPromise = restored.source.self.reservation(promise.record.id)!;
  expect(restoredPromise.record).toMatchObject({ holderId: restored.source.path,
    targetId: restored.sink.path, n: 3, state: 'reserved' });
  expect(restoredPromise.commitMany(restoredMUs as unknown as MU[])).toBe(true);
  expect(restoredPromise.commitMany(restoredMUs as unknown as MU[])).toBe(false);
  restored.manager.flushRetirements();
  restored.manager.flushRetirements();
  assertConsumed(restored, restored.sink, restoredMUs, restored.observed);
  expect(restored.observed.reservedAtConsumption).toEqual(live.observed.reservedAtConsumption);
  expect(restored.sink.getStatistics()).toEqual(live.sink.getStatistics());
  expect(restored.source.totalProcessed).toBe(live.source.totalProcessed);
  expect(restored.manager.liveMuCount).toBe(0);
});
