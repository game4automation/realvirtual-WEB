// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { getSignalSlotFields } from '../../src/core/engine/rv-component-registry';
import { bindTransferSignals } from '../../src/core/storage-locations/transfer/storage-transfer-signals';
import { HANDSHAKE_FAULT } from '../../src/core/storage-locations/transfer/storage-transfer-handshake';
import { registerAction } from '../../src/plugins/des/rv-des-named-actions';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';
import { slotDeclared } from '../../src/core/engine/rv-slot-io';
import { storageTransferFixture as fixture } from './storage-transfer-fixture';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { getProblems } from '../../src/core/hmi/problems-store';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';

describe('StorageTransfer External DES (2475 step 3.3 / 9.7 a)', () => {
  it('uses the shared slot helpers for unwired control and feedback on the component node', () => {
    const f = fixture(1, false);
    expect(f.get('InfeedMu')).toBe(0); // MU 0 is present; only -1 means none.
    expect(f.get('CarryMu')).toBe(-1);
    const mu = f.storeNext(1);
    expect(f.storage.model.slotOf({ id: mu.id, gen: mu.generation })).toBe(1);
    expect(f.get('InfeedMu')).toBe(-1);
    expect(f.get('CarryMu')).toBe(-1);
    expect(f.get('Stock')).toBe(1);
    f.request('Retrieve', 1); f.request('Drop');
    expect(f.sink.totalProcessed).toBe(1);
    f.runner.dispose();
    for (const slot of getSignalSlotFields('StorageTransfer')) {
      expect(slotDeclared(f.transfer.node, slot.field)).toBeNull();
    }
    expect(f.reapply.size).toBe(0);
  });

  it('refuses an unresolved slot address even when a signal with the slot name exists', () => {
    const f = fixture(0);
    f.transfer.node.userData.realvirtual.StorageTransfer.SignalTakeRequest.address = '#missing';
    expect(() => bindTransferSignals(f.self, () => {}))
      .toThrow('StorageTransferSignalUnresolved:SignalTakeRequest');
  });

  it('stores three, retrieves and drops two, and keeps the final MU owned at its place', () => {
    const f = fixture();
    const mus = [0, 1, 2].map(slot => f.storeNext(slot));
    expect(f.transfer.MaxCapacity).toBe(6); // three group places + infeed/carry/outfeed.
    expect(f.transfer.currentLoad).toBe(3);
    expect(f.storage.model.stock(0)).toBe(3);
    expect(f.get('Stock')).toBe(3);
    for (const slot of [0, 1]) { f.request('Retrieve', slot); f.request('Drop'); }
    expect(f.sink.totalProcessed).toBe(2);
    expect(f.transfer.currentLoad).toBe(1);
    expect(f.storage.model.stock()).toBe(1);
    expect(f.storage.model.slotOf({ id: mus[2].id, gen: mus[2].generation })).toBe(2);
    expect(f.get('Stock')).toBe(1);
    expect(f.get('InfeedOccupied')).toBe(false);
    expect(f.get('OutfeedFree')).toBe(true);
    expect(f.get('CarryMu')).toBe(-1);
  });

  it('holds infeed separately from carry and books a held Store request only once', () => {
    const f = fixture(2);
    const a = f.get('InfeedMu');
    f.request('Take');
    const b = f.get('InfeedMu');
    expect(b).not.toBe(a);
    expect(f.get('CarryMu')).toBe(a);
    expect(f.state().carry).toEqual({ id: a, gen: f.manager.getMU(a as number)!.generation });
    expect(f.state().infeed).toEqual({ id: b, gen: f.manager.getMU(b as number)!.generation });
    expect(f.transfer.canAccept(f.runner.createMU())).toBe(false);
    f.set('StoreSlot', 0); f.set('StoreRequest', true); f.drain();
    expect(f.get('StoreAck')).toBe(true);
    f.request('Take'); // B becomes carry while A's Store request remains high.
    const seq = f.storage.model.state.nextSeq;
    f.set('StoreSlot', 1); f.drain();
    f.set('StoreReservation', 123); f.drain();
    f.set('StoreRequest', true); f.drain();
    expect(f.storage.model.state.nextSeq).toBe(seq);
    expect(f.storage.model.stock()).toBe(1);
    expect(f.get('CarryMu')).toBe(b);
    expect(f.storage.model.describe(0)).toMatchObject({ mu: { id: a } });
    f.set('StoreRequest', false); f.drain(); f.set('StoreReservation', 0);
    f.request('Store', 1);
    expect(f.storage.model.stock()).toBe(2);
  });

  it('steps simultaneous raised requests again at the same sim time with fresh carry facts', () => {
    const f = fixture(1);
    const now = f.manager.currentTime;
    for (const kind of ['Take', 'Store', 'Retrieve', 'Drop']) f.set(`${kind}Request`, true);
    f.drain();
    for (const kind of ['Take', 'Store', 'Retrieve', 'Drop']) expect(f.get(`${kind}Ack`)).toBe(true);
    expect(f.get('Fault')).toBe(0);
    expect(f.storage.model.stock()).toBe(0);
    expect(f.sink.totalProcessed).toBe(1);
    expect(f.manager.currentTime).toBe(now);
  });

  it('blocks a Store request held over reset until withdrawn, with empty transfer refs', () => {
    const f = fixture(1);
    f.request('Take'); f.set('StoreRequest', true); f.drain();
    expect(f.storage.model.stock()).toBe(1);
    // Runner reset must reset occupancy itself, without a viewer reset event.
    f.runner.reset(); f.drain();
    expect(f.state()).toMatchObject({ carry: null, outfeed: null, handshake: { store: { phase: 'blocked' } } });
    f.request('Take'); // A fresh infeed can become carry, but the held Store stays blocked.
    f.set('StoreSlot', 1); f.drain();
    expect(f.storage.model.stock()).toBe(0);
    expect(f.get('StoreAck')).toBe(false);
    expect(f.get('Fault')).toBe(0);
    f.set('StoreRequest', false); f.drain(); f.request('Store', 1);
    expect(f.storage.model.stock()).toBe(1);
  });

  it('re-applies all feedback through its own writer and releases subscriptions on disposal', () => {
    const f = fixture(0);
    const feedback = getSignalSlotFields('StorageTransfer').filter(slot => slot.direction === 'plcInput');
    const attempts: Array<[string, string, string]> = [];
    f.signalStore.setWriteAttemptObserver((signal, writer, kind) => { attempts.push([signal, writer, kind]); });
    const slots = f.reapply.size;
    f.runner.reset();
    expect(f.reapply.size).toBe(slots);
    for (const slot of feedback) {
      const rows = attempts.filter(([signal]) => signal === slot.field);
      expect(rows).toHaveLength(1);
      expect(rows[0].slice(1)).toEqual(['component:StorageTransfer:#transfer', 'component']);
    }
    attempts.length = 0;
    f.reapply.reapplyAll();
    expect(attempts).toHaveLength(feedback.length);
    f.drain();
    f.runner.dispose();
    expect(f.reapply.size).toBe(0);
    const events = f.manager.totalEventsProcessed;
    f.set('TakeRequest', true);
    expect(f.manager.totalEventsProcessed).toBe(events);
    expect(f.manager.nextModelEventTime).toBe(Infinity);
    f.signalStore.setWriteAttemptObserver(null);
  });

  it('reports infeed empty and clears the latched fault only on withdrawal', () => {
    const f = fixture(0);
    f.set('TakeRequest', true); f.drain();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.INFEED_EMPTY);
    const mu = f.runner.createMU(); expect(f.transfer.acceptMU(mu)).toBe(true); f.drain();
    expect(f.get('TakeAck')).toBe(false);
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.INFEED_EMPTY);
    f.set('TakeRequest', false); f.drain(); f.request('Take');
  });

  it.each([
    ['Retrieve', 0, HANDSHAKE_FAULT.PLACE_EMPTY],
    ['Retrieve', 3, HANDSHAKE_FAULT.PLACE_NOT_IN_GROUP],
    ['Retrieve', 999, HANDSHAKE_FAULT.PLACE_OUT_OF_RANGE],
  ] as const)('reports %s slot %i without changing occupancy', (kind, slot, fault) => {
    const f = fixture(0);
    f.set(`${kind}Slot`, slot); f.set(`${kind}Request`, true); f.drain();
    expect(f.get('Fault')).toBe(fault);
    expect(f.get(`${kind}Ack`)).toBe(false);
    expect(f.storage.model.stock()).toBe(0);
  });

  it('reports occupied places without losing carry, then allows a different free place', () => {
    const f = fixture(2);
    f.storeNext(0); f.request('Take');
    const carry = f.get('CarryMu');
    f.set('StoreSlot', 0); f.set('StoreRequest', true); f.drain();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_OCCUPIED);
    f.set('StoreSlot', 1); f.drain();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_OCCUPIED);
    expect(f.get('CarryMu')).toBe(carry);
    expect(f.storage.model.stock()).toBe(1);
    f.set('StoreRequest', false); f.drain(); f.request('Store', 1);
  });

  it('honours reservation tokens and rejects foreign, cancelled and reset-stale tokens', () => {
    const f = fixture(1); f.request('Take');
    const token = f.storage.model.reserve(0, '#dispatcher') as number;
    const reject = (slot: number, reservation: number) => {
      f.set('StoreSlot', slot); f.set('StoreReservation', reservation); f.set('StoreRequest', true); f.drain();
      expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_RESERVED);
      expect(f.storage.model.stock()).toBe(0);
      f.set('StoreRequest', false); f.drain();
    };
    reject(0, 0); reject(1, token);
    expect(f.storage.model.cancel(token, '#dispatcher')).toBeNull(); reject(0, token);
    f.storage.model.reset(); reject(0, token);
    const fresh = f.storage.model.reserve(0, '#dispatcher') as number;
    expect(fresh).not.toBe(token);
    f.set('StoreReservation', fresh); f.request('Store', 0);
    expect(f.storage.model.describe(0)).toMatchObject({ reservation: 0, owner: null });
  });

  it('holds the outfeed under back-pressure, rejects Drop when occupied, and retries downstream-ready', () => {
    const f = fixture(2);
    const first = f.storeNext(0); f.storeNext(1);
    f.sink.setFailure(true);
    f.request('Retrieve', 0); f.request('Drop');
    expect(f.get('OutfeedFree')).toBe(false);
    expect(first.restoredPosition).toEqual(f.transfer.node.getWorldPosition(new Vector3()).toArray());
    expect(f.transfer.currentLoad).toBe(2);
    f.request('Retrieve', 1);
    const carry = f.get('CarryMu');
    f.set('DropRequest', true); f.drain();
    expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.OUTFEED_OCCUPIED);
    expect(f.get('CarryMu')).toBe(carry);
    f.sink.setFailure(false); f.transfer.onDownstreamReady(f.sink);
    expect(f.sink.totalProcessed).toBe(1);
    expect(f.get('OutfeedFree')).toBe(true);
    expect(f.get('DropAck')).toBe(false); // A latched rejection does not book on retry.
    f.set('DropRequest', false); f.drain(); f.request('Drop');
    expect(f.sink.totalProcessed).toBe(2);
    expect(f.transfer.currentLoad).toBe(0);
  });

  it('sets down at the live place world position after an upstream tween ends at acceptance', () => {
    const f = fixture(0);
    const visual = { last: new Vector3(), setPosition(v: Vector3) { this.last.copy(v); } };
    const mu = f.runner.createMU(); mu.visual = visual as unknown as DESMU['visual'];
    expect(f.source.acceptMU(mu)).toBe(true);
    f.runner.getTweenRegistry().addPosition(visual, new Vector3(-8, 0, 0), new Vector3(0, 0, 0), 0, 1, mu.id);
    // Requests change in the accept event, before the old transit tween's final render.
    const action = registerAction('Test.StorageTransfer.UpstreamArrival', () => {
      expect(f.source.transferMU(mu)).toBe('moved');
      f.set('StoreSlot', 1); f.set('TakeRequest', true); f.set('StoreRequest', true);
    });
    f.manager.scheduleEventByIndex(1, action, f.source.entityId, mu.id);
    f.runner.tick(1); f.runner.lateTick(1);
    const expected = f.rack.localToWorld(new Vector3(-2, 0.08, -0.5));
    expect(visual.last.distanceTo(expected)).toBeLessThan(1e-9);
    expect(mu.restoredPosition).toEqual(expected.toArray());
    expect(f.storage.model.slotOf({ id: mu.id, gen: mu.generation })).toBe(1);
    f.runner.tick(0.1); f.runner.lateTick(0.1);
    expect(visual.last.distanceTo(expected)).toBeLessThan(1e-9);
  });

  it('keeps the stored world pose on a headless MU for FastForward materialisation', () => {
    const f = fixture(1);
    f.rack.position.add(new Vector3(2, 3, 4)); // no build-time world pose cache
    const mu = f.storeNext(2);
    expect(mu.visual).toBeNull();
    const expected = f.rack.localToWorld(new Vector3(-3, 0.08, -0.5));
    expect(mu.restoredPosition).toEqual(expected.toArray());
  });
});

// Contracts: signals 1/2/4/6/7; plugins 1/2/4/9; node-identity 1/4/5/10/13;
// tier-boundary 5/7. Flow uses DES internals; every command uses schema signal slots.
describe('StorageTransfer shared storage and lifecycle (2475 step 3.4 / 9.7 b)', () => {
  it('keeps two lanes independent for different groups', () => {
    const groups = [0, 1];
    const f = fixture(0, true, groups);
    const a = f.lane(0), b = f.lane(1);
    const secondSlot = groups[1] === 0 ? 1 : 3;
    const first = f.runner.createMU(), second = f.runner.createMU();
    expect(a.transfer.acceptMU(first)).toBe(true);
    expect(b.transfer.acceptMU(second)).toBe(true);
    // Both requests are high before the shared event queue runs.
    a.set('TakeRequest', true); b.set('TakeRequest', true); f.drain();
    expect(a.get('CarryMu')).toBe(first.id); expect(b.get('CarryMu')).toBe(second.id);
    a.set('TakeRequest', false); b.set('TakeRequest', false); f.drain();
    a.set('StoreSlot', 0); b.set('StoreSlot', secondSlot);
    a.set('StoreRequest', true); b.set('StoreRequest', true); f.drain();
    expect(a.get('StoreAck')).toBe(true); expect(b.get('StoreAck')).toBe(true);
    const stock = () => {
      for (const [lane, group] of [[a, groups[0]], [b, groups[1]]] as const) {
        expect(lane.get('Stock')).toBe(f.storage.model.stock(group));
      }
      expect(f.storage.model.stock()).toBe(f.storage.model.state.slots.filter(s => s.mu).length);
    };
    stock();
    expect(f.storage.model.stock()).toBe(2);
    a.set('StoreRequest', false); b.set('StoreRequest', false); f.drain();
    a.sink.setFailure(true);
    a.set('RetrieveSlot', 0); b.set('RetrieveSlot', secondSlot);
    a.set('RetrieveRequest', true); b.set('RetrieveRequest', true); f.drain();
    expect(a.get('RetrieveAck')).toBe(true); expect(b.get('RetrieveAck')).toBe(true);
    expect(a.get('CarryMu')).toBe(first.id); expect(b.get('CarryMu')).toBe(second.id);
    a.set('RetrieveRequest', false); b.set('RetrieveRequest', false); f.drain();
    a.set('DropRequest', true); b.set('DropRequest', true); f.drain();
    expect(a.get('OutfeedFree')).toBe(false); expect(b.get('OutfeedFree')).toBe(true);
    expect(a.sink.totalProcessed).toBe(0); expect(b.sink.totalProcessed).toBe(1);
    stock();
    // B can complete another store/retrieve/drop while A's outfeed stays blocked.
    b.set('DropRequest', false); f.drain();
    const third = f.runner.createMU(); expect(b.transfer.acceptMU(third)).toBe(true); f.drain();
    b.request('Take'); b.request('Store', secondSlot); stock();
    expect(a.get('OutfeedFree')).toBe(false);
    b.request('Retrieve', secondSlot); b.request('Drop'); stock();
    expect(b.sink.totalProcessed).toBe(2);
    expect(a.transfer.currentLoad).toBe(1); expect(b.transfer.currentLoad).toBe(0);
    a.sink.setFailure(false); a.transfer.onDownstreamReady(a.sink); f.drain();
    expect(a.sink.totalProcessed).toBe(1); expect(a.get('OutfeedFree')).toBe(true);
    expect(a.transfer.currentLoad).toBe(0); stock();
  });

  it('refuses a second transfer on the same group without booking or signal writes', () => {
    const f = fixture(0, true, [0, 0]), a = f.lane(0), b = f.lane(1);
    const problem = getProblems().find(p => p.code === 'storage-transfer-duplicate-group');
    expect(problem?.detail).toBe('Transfer2: Group 0 of storage Rack is already served by Transfer; Transfer2 stays inactive.');
    expect(b.transfer.acceptMU(f.runner.createMU())).toBe(false);
    const attempts: string[] = [];
    f.signalStore.setWriteAttemptObserver((_signal, writer) => attempts.push(writer));
    for (const kind of ['Take', 'Store', 'Retrieve', 'Drop']) b.set(`${kind}Request`, true);
    f.drain(); f.reapply.reapplyAll();
    expect(attempts).not.toContain('component:StorageTransfer:#transfer2');
    expect(f.storage.model.stock()).toBe(0);
    expect(a.transfer.acceptMU(f.runner.createMU())).toBe(true); f.drain();
    a.request('Take'); a.request('Store', 0); a.request('Retrieve', 0); a.request('Drop');
    expect(a.sink.totalProcessed).toBe(1);
    expect(b.transfer.currentLoad).toBe(0);
    f.signalStore.setWriteAttemptObserver(null);
  });

  it('removes and re-adds one component through scene unbind without accumulating bindings', () => {
    const f = fixture(0, true, [0, 1]);
    const slots = getSignalSlotFields('StorageTransfer');
    const before = f.signalStore.listenerCounts(), replays = f.reapply.size;
    const authored = f.nodes[0].transferNode.userData.realvirtual.StorageTransfer;
    for (let cycle = 0; cycle < 3; cycle++) {
      delete f.nodes[0].transferNode.userData.realvirtual.StorageTransfer;
      f.runner.rebindScene(); f.connect(); f.drain();
      for (const slot of slots.filter(s => s.direction === 'plcOutput')) {
        expect(f.signalStore.listenerCount(slot.field)).toBe(0);
        const peer = f.nodes[1].signalName(slot.field);
        expect(f.signalStore.listenerCount(peer)).toBe(before.get(peer));
      }
      for (const slot of slots) expect(slotDeclared(f.nodes[0].transferNode, slot.field)).toBeNull();
      const attempts: string[] = [];
      f.signalStore.setWriteAttemptObserver((_signal, writerId) => attempts.push(writerId));
      f.reapply.reapplyAll(); f.drain();
      expect(attempts).not.toContain('component:StorageTransfer:#transfer');
      f.signalStore.setWriteAttemptObserver(null);
      f.nodes[0].transferNode.userData.realvirtual.StorageTransfer = authored;
      f.runner.rebindScene(); f.connect(); f.drain();
      expect(f.signalStore.listenerCounts()).toEqual(before); expect(f.reapply.size).toBe(replays);
      const fresh = f.lane(0);
      expect(fresh.transfer.acceptMU(f.runner.createMU())).toBe(true); f.drain(); fresh.request('Take');
    }
  });

  it('releases DES listeners on kernel mode switches and binds fresh on return', () => {
    const f = fixture(0);
    const baseline = f.signalStore.listenerCounts(), replays = f.reapply.size;
    // DES suspension in isolation. The real dual-mode viewer binding is covered
    // by storage-locations/storage-transfer-continuous.test.ts (phase 5 / 9.17).
    const continuous = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} });
    const kernel = new SimulationKernel({ continuousRunner: continuous,
      topology: { root: f.scene, host: f.host, runHooks: f.runHooks }, desRunnerFactory: () => f.runner });
    kernel.setMode('des'); f.drain();
    expect(f.signalStore.listenerCounts()).toEqual(baseline);
    for (let cycle = 0; cycle < 3; cycle++) {
      kernel.setMode('continuous');
      expect(kernel.mode).toBe('continuous');
      for (const slot of getSignalSlotFields('StorageTransfer').filter(s => s.direction === 'plcOutput')) {
        expect(f.signalStore.listenerCount(slot.field)).toBe(0);
      }
      expect(f.reapply.size).toBe(0);
      const attempts: string[] = [];
      f.signalStore.setWriteAttemptObserver((_signal, writerId) => attempts.push(writerId));
      f.set('TakeRequest', true); f.reapply.reapplyAll(); continuous.tick(1 / 60);
      expect(attempts).not.toContain('component:StorageTransfer:#transfer');
      f.signalStore.setWriteAttemptObserver(null);
      kernel.setMode('des'); f.drain();
      expect(kernel.mode).toBe('des');
      expect(f.signalStore.listenerCounts()).toEqual(baseline); expect(f.reapply.size).toBe(replays);
      expect(f.state().handshake.take.phase).toBe('blocked');
      f.set('TakeRequest', false); f.drain();
      expect(f.transfer.acceptMU(f.runner.createMU())).toBe(true); f.drain(); f.request('Take');
    }
    kernel.dispose();
    expect(f.reapply.size).toBe(0);
    expect(f.signalStore.listenerCounts().size).toBe(0);
  });

  it('revokes a disposed signal binding even when a caller retains its publish function', () => {
    const f = fixture(0);
    f.runner.suspend();
    const binding = bindTransferSignals(f.self, () => {});
    const feedback = { takeAck: true, storeAck: false, retrieveAck: false, dropAck: false,
      fault: 0, infeedOccupied: true, outfeedFree: false, stock: 1, infeedMu: 5, carryMu: 6 } as const;
    binding.publish(feedback); binding.dispose(); binding.dispose();
    const attempts: string[] = [];
    f.signalStore.setWriteAttemptObserver((_signal, writerId) => attempts.push(writerId));
    binding.publish({ ...feedback, stock: 2 }); f.reapply.reapplyAll();
    expect(attempts).toEqual([]); expect(f.reapply.size).toBe(0);
    f.signalStore.setWriteAttemptObserver(null);
  });
});

describe('StorageTransfer review regressions', () => {
  it.each(['reset', 'rebindScene'] as const)('clears filled occupancy on runner %s without a viewer reset event', operation => {
    const f = fixture(2), stored = [f.storeNext(0), f.storeNext(1)];
    expect(f.storage.model.stock()).toBe(2);
    expect(f.sink.totalProcessed).toBe(0);
    f.runner[operation](); f.connect(); f.drain();
    expect(f.storage.model.stock()).toBe(0); expect(f.get('Stock')).toBe(0);
    for (const mu of stored) {
      expect(mu.retired).toBe(true);
      expect(mu.prop.consumed).not.toBe(true);
      expect(f.manager.getMUByRef({ id: mu.id, gen: mu.generation })).toBeNull();
    }
    const lane = f.lane(0);
    // Rebind discovers a new sink and starts sources on the auto-wired topology
    // before connect() restores the lane. Count only the fresh transfer cycle.
    const processedBeforeCycle = lane.sink.totalProcessed;
    if (lane.get('InfeedMu') === -1) { expect(lane.transfer.acceptMU(f.runner.createMU())).toBe(true); f.drain(); }
    const fresh = lane.storeNext(0);
    expect(stored).not.toContain(fresh);
    lane.request('Retrieve', 0); lane.request('Drop');
    expect(fresh.prop.consumed).toBe(true);
    expect(f.storage.model.stock()).toBe(0); expect(lane.sink.totalProcessed).toBe(processedBeforeCycle + 1);
  });

  it.each([
    { Mode: 'Timed', Storage: null },
    { Mode: 'External', Storage: null },
    { Mode: 'Timed', Storage: { address: '#rack' }, TravelSpeed: 0 },
    { Mode: 'External', Storage: { address: '#rack' }, Group: 0.5 },
  ])('keeps invalid transfer %j inert while a Source to Sink line runs', transfer => {
    const f = fixture(2, true, [0], { transfer, directLine: true });
    expect(f.source.self.prop.LimitNumber).toBe(true);
    const expectedCount = Number(f.source.self.prop.MaxNumberMUs);
    // Startup emits one MU. The sink's synchronous wake is suppressed by the
    // Source's re-entrancy guard; Interval=0 uses the 3 s heartbeat for the next.
    // drain() only processes the current timestamp, so advance to each arrival.
    for (let arrival = 1; arrival < expectedCount; arrival++) {
      const next = f.manager.nextModelEventTime;
      expect(Number.isFinite(next)).toBe(true);
      expect(f.manager.processAnimated(next - f.manager.currentTime)).toBeLessThan(10000);
    }
    expect(f.source.toSnapshot()).toMatchObject({ sourceGenerated: expectedCount, sourcePending: null });
    expect(f.sink.totalProcessed).toBe(expectedCount);
    expect(f.transfer.acceptMU(f.runner.createMU())).toBe(false);
    expect(f.storage.model.stock()).toBe(0);
    const problem = getProblems().find(p => p.code === 'storage-transfer-configuration');
    expect(problem).toBeDefined();
    if (transfer.Storage === null) expect(problem?.detail).toContain('StorageTransferStorageAddressRequired');
    if (transfer.Mode === 'Timed' && transfer.Storage !== null) expect(problem?.detail).toContain('StorageTransferInvalidKinematics');
    expect(f.self.local.signals).toBeUndefined();
    const attempts: string[] = [];
    f.signalStore.setWriteAttemptObserver((_signal, writer) => attempts.push(writer));
    f.set('TakeRequest', true); f.drain(); f.reapply.reapplyAll();
    expect(attempts).not.toContain('component:StorageTransfer:#transfer');
    f.signalStore.setWriteAttemptObserver(null);
  });

  it('does not map 24000 place facts on repeated DES handshake steps', () => {
    const f = fixture(0); Object.assign(f.storage, { Aisles: 1, Columns: 200, Levels: 60, Sides: 'Two' }); f.runner.reset(); f.drain();
    expect(f.storage.placeCount).toBe(24000);
    const map = vi.spyOn(f.storage.model.state.slots, 'map');
    for (let i = 0; i < 12; i++) {
      expect(f.transfer.acceptMU(f.runner.createMU())).toBe(true); f.drain();
      f.request('Take'); f.request('Store', i); f.request('Retrieve', i); f.request('Drop');
    }
    expect(f.sink.totalProcessed).toBe(12); expect(map).not.toHaveBeenCalled();
    map.mockRestore();
  });

  it('retrieves a reserved occupied place only with its exact outbound token', () => {
    const f = fixture(1), mu = f.storeNext(0);
    const token = f.storage.model.reserve(0, '#dispatcher') as number;
    expect(token).toBeGreaterThan(0);
    for (const wrong of [0, token + 1]) {
      f.set('RetrieveReservation', wrong); f.set('RetrieveRequest', true); f.drain();
      expect(f.get('Fault')).toBe(HANDSHAKE_FAULT.PLACE_RESERVED);
      expect(f.storage.model.stock()).toBe(1); expect(f.get('CarryMu')).toBe(-1);
      f.set('RetrieveRequest', false); f.drain();
    }
    f.set('RetrieveReservation', token); f.request('Retrieve', 0);
    expect(f.get('CarryMu')).toBe(mu.id);
    expect(f.storage.model.describe(0)).toMatchObject({ reservation: 0, owner: null });
    f.request('Drop'); expect(f.sink.totalProcessed).toBe(1);
  });
});
