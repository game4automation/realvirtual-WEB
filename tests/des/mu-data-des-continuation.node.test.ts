// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { stationWorld, equalBytes } from './mu-data-des-station-fixture';
import type { RVBarcodeReader } from '../../src/core/engine/rv-barcode-reader';
import type { RVMUDataWriter } from '../../src/core/engine/rv-mu-data-writer';
import { slotCommand, slotCommandListeners, slotFeedbackSource, slotFeedbackValue, slotTryRead } from '../../src/core/engine/rv-slot-io';
import { getProblems } from '../../src/core/hmi/problems-store';
import { MUDataDESStations, type MUDataStationSnapshot } from '../../src/features/mu-data-des-stations';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';
import { RunReleasedSignal } from '../../src/plugins/des/rv-des-run-guard';
import { toSnapshotData } from '../../src/core/engine/rv-snapshot-contract';
import type { MUDataJson } from '../../src/core/engine/rv-mu-data-doc-types';

type World = Awaited<ReturnType<typeof stationWorld>>;
type Options = { reader?: Partial<RVBarcodeReader>; writer?: Partial<RVMUDataWriter>;
  sink?: boolean; processingTime?: number; direct?: boolean };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const snapshot = (w: World) => w.snapshot();
const bytes = (w: World) => JSON.stringify(snapshot(w));
const state = (saved: DESSnapshotV4) => saved.parts.find(part => part.key === 'mu.data')!.state as unknown as MUDataStationSnapshot;
const part = <T>(saved: DESSnapshotV4, key: string) => saved.parts.find(item => item.key === key)!.state as unknown as T;
const machine = (saved: DESSnapshotV4, kind: 'reader' | 'writer') => state(saved).stations.find(station => station.kind === kind)!.machine;

async function rig(options: Options = {}) {
  const w = await stationWorld({ documents: true, sink: options.sink, processingTime: options.processingTime });
  const trigger = w.signal('trigger', false, 'PLCOutputBool'), value = w.signal('value', 0, 'PLCOutputInt');
  const reader = w.reader({ Trigger: options.direct ? null : trigger,
    Busy: w.signal('busy', false, 'PLCInputBool'), ReadOK: w.signal('ok', false, 'PLCInputBool'),
    NoRead: w.signal('noRead', false, 'PLCInputBool'), ReadCount: w.signal('count', 0, 'PLCInputInt'),
    DataInt: w.signal('dataInt', 0, 'PLCInputInt'), DataFloat: w.signal('dataFloat', 0, 'PLCInputFloat'),
    DataBool: w.signal('dataBool', false, 'PLCInputBool'), DataText: w.signal('dataText', '', 'PLCInputText'), ...options.reader });
  const writer = w.writer({ Source: 'Signal', TriggerOnEnter: false, Trigger: options.direct ? null : trigger,
    ValueInt: options.direct ? null : value, Written: w.signal('written', false, 'PLCInputBool'), ...options.writer });
  w.start();
  return { w, reader, writer };
}
type Rig = Awaited<ReturnType<typeof rig>>;
function arrive(r: Rig, value = 17) {
  const mu = r.w.mu(value); expect(r.w.subject.acceptMU(mu)).toBe(true); return mu;
}
function signalBatch(r: Rig, values: Record<string, boolean | number | string>) {
  r.w.signalStore.setMany(values, r.w.manager.currentTime);
}
function listen(station: object, field: string, callback: () => void): () => void {
  const source = slotFeedbackSource(station, field)!;
  source.addFeedbackListener(callback); return () => source.removeFeedbackListener(callback);
}

/** Independent A, fresh B and a primed B-immediate; compare raw frames, never normalized subsets. */
async function continuation(options: Options, prime: (r: Rig) => void | Promise<void>) {
  const a = await rig(options), b = await rig(options), immediate = await rig(options);
  await prime(a); await prime(immediate);
  const cut = snapshot(a.w), raw = JSON.stringify(cut);
  expect(state(cut).stations).toHaveLength(2);
  equalBytes(bytes(immediate.w), raw, 'B-immediate before restore');
  for (const r of [b, immediate]) {
    // The run horizon is configuration, outside fullSnapshot; the target must use the same horizon.
    if (r.w.runner.endTime !== a.w.runner.endTime) r.w.runner.setEndTime(a.w.runner.endTime);
    r.w.runner.restoreFull(clone(cut)); equalBytes(bytes(r.w), raw, r === b ? 'B after restore' : 'B-immediate after restore');
  }
  return { all: [a, b, immediate], a, b, immediate, cut };
}
function equalFrames(all: Rig[]) {
  const expected = bytes(all[0].w);
  for (const [index, r] of all.entries()) if (index) equalBytes(bytes(r.w), expected, `continuation world ${index} against A`);
}
function rejectUnchanged(r: Rig, saved: DESSnapshotV4, message: string | RegExp) {
  const before = bytes(r.w);
  const rng = JSON.stringify(part(snapshot(r.w), 'des.rng'));
  const writes = vi.fn(), off = r.w.signalStore.observeWrites(writes);
  try { expect(() => r.w.runner.restoreFull(saved)).toThrow(message); }
  finally { off(); }
  expect(writes).not.toHaveBeenCalled(); equalBytes(bytes(r.w), before, 'live frame after rejected restore');
  equalBytes(JSON.stringify(part(snapshot(r.w), 'des.rng')), rng, 'RNG after rejected restore');
}

describe('mu.data v1 station continuation through the real feature', () => {
  it('continues causally ordered zero-duration visits without moving interleaved MU sequence slots', async () => {
    const make = async () => {
      const w = await stationWorld({ documents: true, processingTime: 0, secondProcessingTime: 0 });
      w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
      const writer = w.writer({ Source: 'Counter', CounterStart: 9 }), reader = w.reader({}, w.other);
      w.start(); return { w, writer, reader };
    };
    const a = await make(), b = await make(), immediate = await make();
    for (const r of [a, immediate]) {
      const first = r.w.mu(17), second = r.w.mu(23);
      // Reenter with another MU while the outer MU still waits for its arrival report.
      const off = r.w.runner.simEvents.onMuDeparted!('test.interleaved-arrivals', event => {
        if (event.id === first.id && event.generation === first.generation && event.componentKey === r.w.subject.desId)
          expect(r.w.subject.acceptMU(second)).toBe(true);
      });
      r.w.at(0, () => expect(r.w.subject.acceptMU(first)).toBe(true));
      try { expect(r.w.manager.processUpTo(0, 1).processed).toBe(1); } finally { off(); }
    }
    const cut = snapshot(a.w), raw = JSON.stringify(cut);
    expect(state(cut).seq).toBe(6);
    expect(state(cut).pending.map(entry => [entry.seq, entry.id, entry.kind,
      state(cut).stations.find(station => station.owner === entry.owner)!.kind])).toEqual([
      [1, 0, 'arrival', 'writer'],
      [2, 1, 'arrival', 'writer'],
      [3, 1, 'departure', 'writer'],
      [4, 1, 'arrival', 'reader'],
      [5, 0, 'departure', 'writer'],
      [6, 0, 'arrival', 'reader'],
    ]);
    equalBytes(bytes(immediate.w), raw, 'interleaved B-immediate before restore');
    for (const r of [b, immediate]) {
      const writes = vi.fn(), off = r.w.store.onDocumentChange(writes);
      const signals = vi.fn(), offSignals = r.w.signalStore.observeWrites(signals);
      const feedback = vi.fn(), offCount = listen(r.reader, 'ReadCount', feedback), offWritten = listen(r.writer, 'Written', feedback);
      try {
        r.w.runner.restoreFull(clone(cut));
        expect(writes).not.toHaveBeenCalled(); expect(signals).not.toHaveBeenCalled();
        expect(feedback).not.toHaveBeenCalled();
      } finally { off(); offSignals(); offCount(); offWritten(); }
      equalBytes(bytes(r.w), raw, r === b ? 'interleaved B after restore' : 'interleaved B-immediate after restore');
    }
    for (const r of [a, b, immediate]) {
      const writes: number[] = [], reads: unknown[] = [];
      const off = r.w.store.onDocumentChange(change => {
        if (change.writer.startsWith('component:MUDataWriter:')) writes.push(change.id);
      });
      const offRead = listen(r.reader, 'ReadCount', () => reads.push(slotFeedbackValue(r.reader, 'DataInt')));
      try { r.w.flush(.1); } finally { off(); offRead(); }
      expect(writes).toEqual([0, 1]); expect(reads).toEqual([10, 9]);
      expect(r.w.store.get(0, 'value')).toBe(9); expect(r.w.store.get(1, 'value')).toBe(10);
      expect(r.writer.captureStationState().counter).toBe(11);
      expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(2); expect(slotFeedbackValue(r.reader, 'DataInt')).toBe(9);
      const saved = state(snapshot(r.w));
      expect(saved.pending).toEqual([]);
      expect(saved.stations.find(station => station.kind === 'writer')!.occupants).toEqual([]);
      expect(saved.stations.find(station => station.kind === 'reader')!.occupants.map(target => [target.id, target.arrivalSeq]))
        .toEqual([[1, 4], [0, 6]]);
    }
    equalBytes(bytes(b.w), bytes(a.w), 'interleaved continuation B against A');
    equalBytes(bytes(immediate.w), bytes(a.w), 'interleaved continuation B-immediate against A');
  });

  it('rolls back an advanced world and resumes a real intermediate-rate NoRead decision byte-identically', async () => {
    const original = MUDataDESStations.prototype.random;
    let firstDraw = -1;
    const draw = vi.spyOn(MUDataDESStations.prototype, 'random').mockImplementation(function (this: MUDataDESStations, station) {
      const value = original.call(this, station); firstDraw = value; return value;
    });
    try { const probe = await rig({ reader: { ReadTime: .2 } }); arrive(probe); probe.w.flush(); }
    finally { draw.mockRestore(); }
    // Choose an interior rate above the actual first draw, without substituting or skipping a stream draw.
    const rate = (firstDraw + 1) * 50; expect(rate).toBeGreaterThan(0); expect(rate).toBeLessThan(100);
    const options: Options = { reader: { ReadTime: .2, NoReadRate: rate },
      writer: { Source: 'Counter', CounterStart: 5, TriggerOnEnter: true } };
    const a = await rig(options), cold = await rig(options), rollback = await rig(options);
    for (const r of [a, rollback]) { arrive(r); r.w.flush(); }
    const cut = snapshot(a.w), raw = JSON.stringify(cut);
    const read = machine(cut, 'reader') as ReturnType<RVBarcodeReader['captureStationState']>;
    expect(read.phase).toBe('reading'); expect(read.randomNoRead).toBe(true); equalBytes(bytes(rollback.w), raw);
    cold.w.runner.restoreFull(clone(cut)); equalBytes(bytes(cold.w), raw);
    expect(cold.reader.captureStationState().randomNoRead).toBe(true);
    rollback.w.flush(.2);
    rollback.w.subject.releaseMU(rollback.w.manager.getMU(0)! as ReturnType<World['mu']>);
    arrive(rollback, 41); signalBatch(rollback, { trigger: true, value: 99 }); rollback.w.flush(.4);
    arrive(rollback, 51); signalBatch(rollback, { trigger: false, value: 123 }); rollback.w.flush(.4);
    signalBatch(rollback, { trigger: true, value: 321 }); rollback.w.flush(.4);
    const ahead = snapshot(rollback.w);
    expect(JSON.stringify(ahead)).not.toBe(raw);
    expect(slotFeedbackValue(rollback.reader, 'ReadCount')).toBe(2);
    expect(rollback.writer.captureStationState().counter).toBeGreaterThan(6);
    expect(state(ahead).stations.every(station => station.occupants.length === 2)).toBe(true);
    expect(part(ahead, 'des.rng')).not.toEqual(part(cut, 'des.rng'));
    rollback.w.runner.restoreFull(clone(cut)); equalBytes(bytes(rollback.w), raw);
    expect(rollback.reader.captureStationState().randomNoRead).toBe(read.randomNoRead);
    expect(rollback.w.manager.getMU(1)).toBeNull(); expect(rollback.w.manager.getMU(2)).toBeNull();
    for (const r of [a, cold, rollback]) {
      r.w.flush(.2); signalBatch(r, { trigger: true, value: 11 }); r.w.flush(.4);
      r.w.subject.releaseMU(r.w.manager.getMU(0)! as ReturnType<World['mu']>); arrive(r, 61); r.w.flush(1);
      expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(3); expect(r.writer.captureStationState().counter).toBe(8);
    }
    equalFrames([a, cold, rollback]);
  });

  it.each(['empty', 'departed-live'] as const)('continues an accepted NoRead attempt with an %s target', async kind => {
    const run = await continuation({ reader: { ReadTime: .2, TriggerOnEnter: false }, writer: { Trigger: null } }, r => {
      const mu = kind === 'departed-live' ? arrive(r) : null;
      r.w.flush(); signalBatch(r, { trigger: true }); r.w.flush();
      if (mu) { r.w.subject.releaseMU(mu); r.w.flush(); }
    });
    expect(machine(run.cut, 'reader')).toMatchObject({ phase: 'reading', targetLost: true });
    if (kind === 'empty') expect((machine(run.cut, 'reader') as ReturnType<RVBarcodeReader['captureStationState']>).target).toBeNull();
    for (const r of run.all) { r.w.flush(.2); expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true); }
    equalFrames(run.all);
  });

  it('marks lifecycle entries delivered after retirement as historical without reading a freed document', async () => {
    const run = await continuation({}, r => {
      const old = r.w.mu(33); r.w.manager.retireMU(old);
      r.w.manager.pluginLifecycle.arrive(old, r.w.subject.desId, r.w.manager.currentTime);
      r.w.manager.pluginLifecycle.depart(old, r.w.subject.desId, r.w.manager.currentTime);
    });
    expect(state(run.cut).pending).toHaveLength(4);
    for (const entry of state(run.cut).pending) {
      expect(entry.gone).toBe(true); expect(entry.muRef).toBeUndefined();
      if (entry.kind === 'arrival') expect(entry.doc).toBeNull();
    }
    for (const r of run.all) {
      const reused = r.w.mu(99); expect(reused.id).toBe(0); expect(reused.generation).toBe(1);
      r.w.flush(); expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(1);
      expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true); expect(r.w.store.get(reused.id, 'value')).toBe(99);
    }
    equalFrames(run.all);
  });

  it('skips document reads for retirement without a station reference', async () => {
    const r = await rig(), mu = r.w.mu(37), get = vi.spyOn(r.w.store, 'get');
    try { r.w.manager.retireMU(mu); expect(get).not.toHaveBeenCalled(); } finally { get.mockRestore(); }
    expect(state(snapshot(r.w)).pending).toEqual([]);
    expect(getProblems().some(problem => problem.id.startsWith('mu-data-retirement-document:'))).toBe(false);
  });

  it('captures a retirement document referenced only by a departed reader target', async () => {
    const options: Options = { reader: { ReadTime: .2 } };
    const a = await rig(options), mu = arrive(a, 41); a.w.flush();
    a.w.subject.releaseMU(mu); a.w.flush();
    const before = state(snapshot(a.w));
    expect(before.pending).toEqual([]); expect(before.stations.every(station => station.occupants.length === 0)).toBe(true);
    const get = vi.spyOn(a.w.store, 'get');
    try { a.w.manager.retireMU(mu); expect(get).toHaveBeenCalledWith(mu.id, [], mu.generation); }
    finally { get.mockRestore(); }
    const cut = snapshot(a.w); expect(machine(cut, 'reader')).toMatchObject({ target: { gone: true, doc: '{"value":41}' } });
    const b = await rig(options); b.w.runner.restoreFull(clone(cut)); equalBytes(bytes(b.w), JSON.stringify(cut));
    for (const r of [a, b]) { r.w.flush(.2); expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true); }
    equalFrames([a, b]);
  });

  it.each(['throw', 'unencodable'] as const)('retires and keeps doc=null when retirement encoding encounters %s', async mode => {
    const r = await rig(), mu = arrive(r); r.w.subject.releaseMU(mu);
    const get = vi.spyOn(r.w.store, 'get').mockImplementationOnce(() => {
      if (mode === 'throw') throw new Error('retirement root read failed');
      return { invalid: 1n } as unknown as MUDataJson;
    });
    const retire = vi.spyOn(r.w.store, 'retire');
    try {
      expect(() => r.w.manager.retireMU(mu)).not.toThrow();
      expect(get).toHaveBeenCalledTimes(1); expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith({ id: mu.id, generation: mu.generation });
    } finally { get.mockRestore(); retire.mockRestore(); }
    const saved = snapshot(r.w);
    expect(state(saved).pending.filter(entry => entry.kind === 'arrival').every(entry => entry.doc === null)).toBe(true);
    expect(part<{ docs: unknown[]; bare: unknown[] }>(saved, 'mu.data')).toMatchObject({ docs: [], bare: [] });
    expect(getProblems().some(problem => problem.id.startsWith('mu-data-retirement-document:'))).toBe(true);
    expect(getProblems().some(problem => problem.code === 'des-plugin-lifecycle-listener')).toBe(false);
    r.w.flush(); expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true);
    r.w.viewer.emit('model-cleared');
    expect(getProblems().some(problem => problem.id.startsWith('mu-data-retirement-document:'))).toBe(false);
  });
  it.each(['reading', 'trigger-high', 'written', 'last-path', 'pending-material', 'queued-batches'] as const)(
    'continues %s with A / B / B-immediate raw equality', async cutKind => {
      const options: Options = {
        reader: { ReadTime: cutKind === 'reading' ? .2 : 0 },
        writer: { Source: 'Constant', Constant: '23', TriggerOnEnter: cutKind === 'written' },
      };
      const run = await continuation(options, r => {
        arrive(r);
        if (cutKind === 'pending-material') return;
        r.w.flush();
        if (cutKind === 'trigger-high' || cutKind === 'last-path') {
          signalBatch(r, { trigger: true }); r.w.flush();
        }
        if (cutKind === 'queued-batches') {
          signalBatch(r, { trigger: true, value: 11 });
          signalBatch(r, { trigger: false });
          signalBatch(r, { trigger: true, value: 29 });
        }
      });
      const reader = machine(run.cut, 'reader') as ReturnType<RVBarcodeReader['captureStationState']>;
      if (cutKind === 'reading') expect(reader).toMatchObject({ phase: 'reading', due: .2 });
      if (cutKind === 'trigger-high') expect(state(run.cut).stations.every(s => s.triggerLevel)).toBe(true);
      if (cutKind === 'written') expect(machine(run.cut, 'writer')).toMatchObject({ written: true, writtenDue: 1 / 60 });
      if (cutKind === 'last-path') expect(reader.lastSuccessfulPath).not.toBeNull();
      if (cutKind === 'pending-material') expect(state(run.cut).pending).toHaveLength(2);
      if (cutKind === 'queued-batches') expect(run.a.w.runner.simEvents.queuedBatches!('mu.data')).toBe(3);
      expect(state(run.cut)).not.toHaveProperty('pendingBatch'); expect(state(run.cut)).not.toHaveProperty('deliveredImage');
      for (const r of run.all) {
        r.w.flush(.2);
        signalBatch(r, { trigger: false }); r.w.flush();
        signalBatch(r, { trigger: true }); r.w.flush(.4);
      }
      equalFrames(run.all);
      expect(slotFeedbackValue(run.b.reader, 'ReadOK')).toBe(true);
      expect(slotFeedbackValue(run.b.reader, 'ReadCount')).toBeGreaterThan(0);
      // A continuation with a real changed input must fail the byte comparison.
      signalBatch(run.b, { trigger: false }); run.b.w.flush();
      expect(bytes(run.b.w)).not.toBe(bytes(run.a.w));
    });

  it('restores between every A1 step and before settle, keeping old/new targets and batch values', async () => {
    const options: Options = { reader: { TriggerOnEnter: false }, writer: { Source: 'Signal' } };
    const run = await continuation(options, r => {
      arrive(r, 3); r.w.flush();
    });
    const actions = [
      (r: Rig) => signalBatch(r, { trigger: true, value: 11 }),
      (r: Rig) => { const old = r.w.manager.getMU(0)! as ReturnType<World['mu']>; r.w.subject.releaseMU(old); arrive(r, 5); },
      (r: Rig) => signalBatch(r, { trigger: false }),
      (r: Rig) => signalBatch(r, { trigger: true, value: 29 }),
    ];
    for (const action of actions) {
      for (const r of run.all) action(r);
      equalFrames(run.all);
      const cut = snapshot(run.a.w);
      const cold = await rig(options);
      for (const r of [cold, run.immediate]) { r.w.runner.restoreFull(clone(cut)); equalBytes(bytes(r.w), JSON.stringify(cut)); }
      run.all[1] = cold;
    }
    expect(state(snapshot(run.a.w)).pending.map(entry => entry.afterBatch)).toEqual([1, 1, 1, 1]);
    for (const r of run.all) {
      r.w.flush();
      expect(r.w.store.get(0, 'value')).toBe(11); expect(r.w.store.get(1, 'value')).toBe(29);
      expect(slotFeedbackValue(r.reader, 'DataInt')).toBe(29); expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(2);
      r.w.flush(.1);
    }
    equalFrames(run.all);
  });

  it.each([[0, true], [.2, true], [0, false]] as const)(
    'keeps retired A3 arrivals at ReadTime=%s, document=%s across ID reuse', async (ReadTime, hasDocument) => {
    const run = await continuation({ sink: true, processingTime: 0, reader: { ReadTime },
      writer: { Source: 'Counter', CounterStart: 4, TriggerOnEnter: true } }, r => {
      // Zero-time Station transfer is synchronous; cut after its enclosing event, before Core.Settle.
      r.w.at(0, () => {
        const old = arrive(r, 37);
        if (!hasDocument) r.w.store.delete(old.id);
      });
      expect(r.w.manager.processUpTo(0, 1).processed).toBe(1);
      expect(r.w.manager.getMU(0)).toBeNull();
    });
    const historical = state(run.cut).pending;
    expect(historical.length, `pending.length=${historical.length}; ReadTime=${ReadTime}; document=${hasDocument}; reader=${JSON.stringify(machine(run.cut, 'reader'))}; pending=${JSON.stringify(historical)}; occupants=${JSON.stringify(state(run.cut).stations.map(({ owner, occupants }) => ({ owner, occupants })))}`).toBeGreaterThan(0);
    expect(historical.every(entry => entry.gone)).toBe(true);
    expect(historical.filter(entry => entry.kind === 'arrival').every(entry => entry.doc === (hasDocument ? '{"value":37}' : null))).toBe(true);
    expect(historical.every(entry => !Object.hasOwn(entry, 'muRef'))).toBe(true);
    for (const r of run.all) {
      const reused = r.w.mu(99);
      expect(reused.id).toBe(historical[0].id); expect(reused.generation).toBe(historical[0].generation + 1);
      r.w.flush();
      if (ReadTime > 0) {
        expect(r.reader.captureStationState()).toMatchObject({ phase: 'reading', targetLost: true,
          target: { gone: true }, due: ReadTime, readCount: 0 });
      }
      r.w.flush(.2);
      expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(1);
      expect(slotFeedbackValue(r.reader, 'ReadOK')).toBe(ReadTime === 0 && hasDocument);
      if (ReadTime === 0 && hasDocument) expect(slotFeedbackValue(r.reader, 'DataInt')).toBe(37);
      else expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true);
      expect(r.writer.captureStationState().counter).toBe(4);
      expect(r.w.store.get(reused.id, 'value', reused.generation)).toBe(99);
    }
    equalFrames(run.all);
  });

  it('keeps a retired in-flight reader target historical until its deadline', async () => {
    const run = await continuation({ reader: { ReadTime: .2 } }, r => {
      const mu = arrive(r, 41); r.w.flush();
      r.w.subject.releaseMU(mu); r.w.manager.retireMU(mu);
    });
    expect(machine(run.cut, 'reader')).toMatchObject({ target: { gone: true, doc: '{"value":41}' }, targetLost: true });
    for (const r of run.all) { r.w.flush(.2); expect(slotFeedbackValue(r.reader, 'NoRead')).toBe(true); }
    equalFrames(run.all);
  });

  it('retains the same-path output policy after restoring lastSuccessfulPath', async () => {
    const run = await continuation({ reader: { Field: 'payload', TriggerOnEnter: false }, writer: { Trigger: null } }, r => {
      const mu = arrive(r); expect(r.w.store.set(mu.id, ['payload'], 'retained', 'station-test', mu.generation)).toBe(true);
      r.w.flush(); signalBatch(r, { trigger: true }); r.w.flush();
      expect(slotFeedbackValue(r.reader, 'DataText')).toBe('retained');
      expect(r.w.store.set(mu.id, ['payload'], 47, 'station-test', mu.generation)).toBe(true);
      signalBatch(r, { trigger: false }); r.w.flush();
    });
    for (const r of run.all) {
      signalBatch(r, { trigger: true }); r.w.flush();
      expect(slotFeedbackValue(r.reader, 'DataInt')).toBe(47);
      expect(slotFeedbackValue(r.reader, 'DataText')).toBe('');
    }
    equalFrames(run.all);
  });

  it('ends the old pulse before the new batch at the same time, with cuts before and after', async () => {
    const options: Options = { reader: { TriggerOnEnter: false }, writer: { Source: 'Counter' } };
    const run = await continuation(options, r => {
      arrive(r); r.w.flush(); signalBatch(r, { trigger: true }); r.w.flush();
    });
    const due = run.a.writer.captureStationState().writtenDue!;
    for (const r of run.all) {
      const edges: unknown[] = [];
      const off = listen(r.writer, 'Written', () => edges.push(slotFeedbackValue(r.writer, 'Written')));
      r.w.at(due, () => { signalBatch(r, { trigger: false }); signalBatch(r, { trigger: true }); });
      r.w.flush(due); off();
      expect(edges).toEqual([false, true]);
      expect(r.writer.captureStationState().counter).toBe(3);
      expect(r.writer.captureStationState().writtenDue).toBe(due + 1 / 60);
    }
    equalFrames(run.all);
    const after = snapshot(run.a.w);
    const cold = await rig(options);
    for (const r of [cold, run.immediate]) { r.w.runner.restoreFull(clone(after)); equalBytes(bytes(r.w), JSON.stringify(after)); }
    run.all[1] = cold;
    for (const r of run.all) r.w.flush(due + 1 / 60);
    equalFrames(run.all);
    expect(slotFeedbackValue(cold.writer, 'Written')).toBe(false);
  });

  it.each(['reading', 'pulse'] as const)('keeps %s across run end, continueRun and restore', async kind => {
    const run = await continuation({ reader: { ReadTime: .2 }, writer: { Source: 'Constant', TriggerOnEnter: true } }, async r => {
      arrive(r); r.w.flush();
      r.w.runner.setEndTime(kind === 'pulse' ? .005 : .1); await r.w.runner.runFastForward();
      expect(r.w.runner.runComplete?.reason).toBe('duration-reached');
      if (kind === 'pulse') expect(slotFeedbackValue(r.writer, 'Written')).toBe(true);
      else expect(slotFeedbackValue(r.reader, 'Busy')).toBe(true);
      expect(r.w.runner.continueRun()).toBe(true);
    });
    for (const r of run.all) { r.w.runner.setEndTime(1); await r.w.runner.runFastForward(); }
    equalFrames(run.all); expect(slotFeedbackValue(run.b.reader, 'ReadCount')).toBe(1);
  });

  it('restores observed direct values and trigger levels without an invented edge; the next real edge starts once', async () => {
    const options: Options = { direct: true, reader: { TriggerOnEnter: false }, writer: { Source: 'Signal' } };
    const a = await rig(options), b = await rig(options), immediate = await rig(options);
    for (const r of [a, immediate]) {
      arrive(r); r.w.flush(); slotCommand(r.writer, 'ValueInt', 43);
      slotCommand(r.writer, 'Trigger', true); slotCommand(r.reader, 'Trigger', true); r.w.flush(.1);
    }
    const cut = snapshot(a.w), raw = JSON.stringify(cut);
    expect(state(cut).slots).toContainEqual({ owner: state(cut).stations.find(s => s.kind === 'writer')!.owner, field: 'ValueInt', value: 43 });
    const commands = vi.fn(), attempts = vi.fn(); slotCommandListeners.add(commands);
    for (const r of [b, immediate]) r.w.signalStore.setWriteAttemptObserver(attempts);
    try {
      for (const r of [b, immediate]) { r.w.runner.restoreFull(clone(cut)); equalBytes(bytes(r.w), raw); }
      expect(commands).not.toHaveBeenCalled(); expect(attempts).not.toHaveBeenCalled();
    } finally {
      slotCommandListeners.delete(commands);
      for (const r of [b, immediate]) r.w.signalStore.setWriteAttemptObserver(null);
    }
    for (const r of [a, b, immediate]) {
      r.w.runner.simEvents.wake('mu.data'); r.w.flush();
      expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(1);
      slotCommand(r.writer, 'Trigger', false); slotCommand(r.reader, 'Trigger', false); r.w.flush();
      slotCommand(r.writer, 'ValueInt', 61);
      slotCommand(r.writer, 'Trigger', true); slotCommand(r.reader, 'Trigger', true); r.w.flush(.2);
      expect(r.w.store.get(0, 'value')).toBe(61); expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(2);
    }
    equalFrames([a, b, immediate]);
    slotCommand(immediate.writer, 'ValueInt', 88);
    immediate.w.runner.restoreFull(clone(cut)); equalBytes(bytes(immediate.w), raw);
    expect(slotTryRead(immediate.w.signalStore, immediate.writer, 'ValueInt', null)).toBe(43);
    expect(state(snapshot(immediate.w)).slots).toEqual(state(cut).slots);
  });

  it('restores feedback, RNG, queued work and signal images silently, including shuffled object keys', async () => {
    const a = await rig({ reader: { ReadTime: .2 }, writer: { Source: 'Counter', TriggerOnEnter: true } });
    arrive(a); a.w.flush(); signalBatch(a, { trigger: true, value: 19 });
    const cut = snapshot(a.w), raw = JSON.stringify(cut);
    const b = await rig({ reader: { ReadTime: .2 }, writer: { Source: 'Counter', TriggerOnEnter: true } });
    const writes = vi.fn(), attempts = vi.fn(); b.w.signalStore.setWriteAttemptObserver(attempts);
    const offWrites = b.w.signalStore.observeWrites(writes);
    const feedback = vi.fn();
    const offReader = listen(b.reader, 'Busy', feedback);
    const offWriter = listen(b.writer, 'Written', feedback);
    const draw = vi.spyOn(MUDataDESStations.prototype, 'random');
    const shuffled = (value: unknown): unknown => Array.isArray(value) ? value.map(shuffled)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, shuffled(item)])) : value;
    try {
      const reordered = clone(cut), muPart = reordered.parts.find(item => item.key === 'mu.data')!;
      muPart.state = shuffled(muPart.state) as typeof muPart.state;
      b.w.runner.restoreFull(reordered);
      expect(writes).not.toHaveBeenCalled(); expect(attempts).not.toHaveBeenCalled(); expect(feedback).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
      equalBytes(bytes(b.w), raw);
      expect(snapshot(b.w).eventQueue).toEqual(cut.eventQueue);
      expect(part(snapshot(b.w), 'des.rng')).toEqual(part(cut, 'des.rng'));
    } finally { offWrites(); offReader(); offWriter(); draw.mockRestore(); b.w.signalStore.setWriteAttemptObserver(null); }
    for (const r of [a, b]) r.w.flush(.2);
    equalFrames([a, b]);
  });
});

describe('station snapshot rejection and transient gates', () => {
  type SavedTarget = MUDataStationSnapshot['stations'][number]['occupants'][number];
  const readerState = (saved: MUDataStationSnapshot) => saved.stations.find(station => station.kind === 'reader')!.machine as ReturnType<RVBarcodeReader['captureStationState']>;
  const writerState = (saved: MUDataStationSnapshot) => saved.stations.find(station => station.kind === 'writer')!.machine as ReturnType<RVMUDataWriter['captureStationState']>;
  const target = (saved: MUDataStationSnapshot) => readerState(saved).target! as SavedTarget;
  const extra = (value: object, key = 'unexpected') => Object.defineProperty(value, key, { value: 1, enumerable: true, writable: true, configurable: true });
  const nan = () => toSnapshotData(NaN, { participant: 'test', codecs: { '': 'number-tags' } }) as unknown as number;
  const corruptions: Array<{ name: string; message: string; change(saved: MUDataStationSnapshot): void }> = [
    { name: 'duplicate owner', message: 'unknown, duplicate or unordered station owner', change: s => { s.stations[1].owner = s.stations[0].owner; } },
    { name: 'duplicate arrivalSeq', message: 'duplicate or inconsistent arrivalSeq', change: s => { s.stations[1].occupants[0].arrivalSeq = s.stations[0].occupants[0].arrivalSeq; } },
    { name: 'arrivalSeq beyond seq', message: 'invalid station MU identity', change: s => { s.stations[0].occupants[0].arrivalSeq = s.seq + 1; } },
    { name: 'target outside occupants', message: 'reader target is outside occupants', change: s => { target(s).arrivalSeq = s.stations.find(station => station.kind === 'writer')!.occupants[0].arrivalSeq; } },
    { name: 'reading without a target', message: 'reading without target requires targetLost', change: s => { readerState(s).target = null; readerState(s).targetLost = false; } },
    { name: 'afterBatch backwards', message: 'invalid pending afterBatch', change: s => { s.pending[1].afterBatch = 0; } },
    { name: 'afterBatch beyond queue', message: 'invalid pending afterBatch', change: s => { s.pending[s.pending.length - 1].afterBatch = 100; } },
    { name: 'seq gap', message: 'pending seq gap', change: s => { s.pending[2].seq++; s.pending[3].seq++; s.seq++; } },
    { name: 'seq gap at tail', message: 'pending seq gap at tail', change: s => { s.seq++; } },
    { name: 'seq below pending action', message: 'invalid pending station action/seq', change: s => { s.seq = s.pending[s.pending.length - 1].seq - 1; } },
    { name: 'gone arrival without doc', message: 'retired arrival has no document', change: s => { const p = s.pending[0]; p.id = 999; p.gone = true; delete p.muRef; } },
    { name: 'departure with doc', message: 'departure carries a document', change: s => { s.pending[0].kind = 'departure'; s.pending[0].doc = '{}'; } },
    { name: 'station level conflict', message: 'station trigger shadow mismatch', change: s => { s.stations[0].triggerLevel = true; } },
    { name: 'machine level conflict', message: 'station machine trigger level mismatch', change: s => { readerState(s).triggerLevel = true; } },
    { name: 'object input', message: 'invalid station input Trigger', change: s => { Object.assign(s.stations[0].inputs, { Trigger: {} }); } },
    { name: 'null input', message: 'invalid station input ValueInt', change: s => { Object.assign(s.stations.find(station => station.kind === 'writer')!.inputs, { ValueInt: null }); } },
    { name: 'negative counter', message: 'invalid writer state', change: s => { writerState(s).counter = -1; } },
    { name: 'NaN counter', message: 'invalid writer state', change: s => { writerState(s).counter = nan(); } },
    { name: 'negative pending time', message: 'invalid pending station action/seq', change: s => { s.pending[0].t = -1; } },
    { name: 'NaN remaining time', message: 'invalid reader state', change: s => { readerState(s).remaining = nan(); } },
    { name: 'NaN output', message: 'invalid reader feedback', change: s => { readerState(s).outputs.DataFloat = nan(); } },
    { name: 'unknown root key', message: 'station snapshot root: key set mismatch', change: s => { extra(s); } },
    { name: 'unknown station key', message: 'station: key set mismatch', change: s => { extra(s.stations[0]); } },
    { name: 'unknown machine key', message: 'reader machine: key set mismatch', change: s => { extra(readerState(s)); } },
    { name: 'unknown output key', message: 'reader outputs: key set mismatch', change: s => { extra(readerState(s).outputs); } },
    { name: 'unknown target key', message: 'station target: key set mismatch', change: s => { extra(target(s)); } },
    { name: 'unknown MU reference key', message: 'MU reference: key set mismatch', change: s => { extra(target(s).muRef!); } },
    { name: 'unknown pending key', message: 'pending action: key set mismatch', change: s => { extra(s.pending[0]); } },
    { name: 'unknown slot key', message: 'slot: key set mismatch', change: s => { extra(s.slots[0]); } },
    { name: 'unknown binding key', message: 'bindings: key set mismatch', change: s => { extra(s.stations[0].bindings); } },
    { name: 'unknown input key', message: 'inputs: key set mismatch', change: s => { extra(s.stations[0].inputs); } },
    { name: '__proto__ input key', message: 'inputs: key set mismatch', change: s => { extra(s.stations[0].inputs, '__proto__'); } },
  ];
  it.each(corruptions)('rejects $name with its own diagnostic and no commit', async ({ change, message }) => {
    const r = await rig({ reader: { ReadTime: .2 } }); arrive(r); r.w.flush();
    signalBatch(r, { trigger: true, value: 1 }); arrive(r, 27);
    signalBatch(r, { trigger: false }); arrive(r, 39);
    const bad = clone(snapshot(r.w)); change(state(bad)); rejectUnchanged(r, bad, message);
  });

  it('rejects a rebind snapshot with retained names against another prepared inventory without losing source batches', async () => {
    const a = await rig(), b = await rig();
    const nextA = a.w.signal('nextValue', 0, 'PLCOutputInt'), nextB = b.w.signal('nextValue', 0, 'PLCOutputInt');
    signalBatch(a, { value: 19 }); a.writer.ValueInt = nextA; a.writer.reapplyConfig();
    b.writer.ValueInt = nextB; b.writer.reapplyConfig(); b.w.flush();
    const cut = snapshot(a.w);
    expect(state(cut).reads).toEqual(['nextValue', 'trigger', 'value']);
    expect(state(snapshot(b.w)).reads).toEqual(['nextValue', 'trigger']);
    rejectUnchanged(b, cut, /mu-data-snapshot-read-inventory:.*rebind/);
    expect(a.w.runner.simEvents.queuedBatches!('mu.data')).toBe(1); a.w.flush();
    expect(a.w.runner.simEvents.queuedBatches!('mu.data')).toBe(0);
    expect(state(snapshot(a.w)).batchesConsumed).toBe(1);
    // An empty queue must have its completion reported before the cut, as restore reports it too.
    a.w.runner.setEndTime(a.w.runner.endTime);
    expect(a.w.runner.runComplete?.reason).toBe('queue-drained');
    const drained = snapshot(a.w);
    expect(part<{ completeNotified: boolean }>(drained, 'des.manager').completeNotified).toBe(true);
    b.w.runner.restoreFull(clone(drained)); equalBytes(bytes(b.w), JSON.stringify(drained), 'accepted restore after rebind batches drained');
  });

  it('clears reader and writer problems during restore without publishing signals or feedback', async () => {
    const r = await rig({ writer: { Source: 'Constant', TriggerOnEnter: true } }); arrive(r); r.w.flush();
    const saved = snapshot(r.w);
    r.writer.Constant = 'invalid'; r.writer.hostTrigger(true); r.writer.Constant = '9';
    r.reader.ReadTime = -1; r.reader.hostTrigger(true); r.reader.ReadTime = 0;
    expect(getProblems().some(problem => problem.code === 'mu-data-invalid-constant')).toBe(true);
    expect(getProblems().some(problem => problem.code === 'mu-data-invalid-read-time')).toBe(true);
    const attempts = vi.fn(), feedback = vi.fn(); r.w.signalStore.setWriteAttemptObserver(attempts);
    const offA = listen(r.reader, 'Busy', feedback), offB = listen(r.writer, 'Written', feedback);
    try { r.w.runner.restoreFull(clone(saved)); expect(attempts).not.toHaveBeenCalled(); expect(feedback).not.toHaveBeenCalled(); }
    finally { offA(); offB(); r.w.signalStore.setWriteAttemptObserver(null); }
    expect(getProblems().some(problem => ['mu-data-invalid-constant', 'mu-data-invalid-read-time'].includes(problem.code))).toBe(false);
    equalBytes(bytes(r.w), JSON.stringify(saved));
  });

  it.each(['error', 'released'] as const)('opens the gate and propagates a %s failure after holding a pulse batch', async kind => {
    const r = await rig({ reader: { TriggerOnEnter: false }, writer: { Source: 'Counter' } });
    const host = Reflect.get(r.writer, 'host') as MUDataDESStations;
    arrive(r); r.w.flush(); signalBatch(r, { trigger: true }); r.w.flush();
    const due = r.writer.captureStationState().writtenDue!;
    const error = kind === 'error' ? new Error('station pulse callback failed') : new RunReleasedSignal('test', 'hostDue', { released: true });
    const off = listen(r.writer, 'Written', () => { if (slotFeedbackValue(r.writer, 'Written') === false) throw error; });
    r.w.at(due, () => { signalBatch(r, { trigger: false }); signalBatch(r, { trigger: true }); });
    let thrown: unknown;
    try { r.w.flush(due); } catch (cause) { thrown = cause; } finally { off(); }
    expect(thrown).toBe(error); expect(host.evaluating).toBe(false);
    r.w.runner.simEvents.wake('mu.data'); r.w.flush(due); expect(() => snapshot(r.w)).not.toThrow();
  });
  it.each(['owner', 'kind', 'occupant', 'target', 'gone-live', 'deadline', 'pulse-deadline', 'rng', 'doc-size', 'doc-form',
    'slot-shape', 'slot-limit', 'read-inventory', 'missing-state'] as const)(
    'rejects corrupt %s before commit and leaves the live frame byte-identical', async kind => {
      const r = await rig({ reader: { ReadTime: .2 }, writer: { Source: 'Counter', TriggerOnEnter: kind === 'pulse-deadline' } });
      arrive(r); r.w.flush();
      if (kind === 'gone-live' || kind.startsWith('doc-')) arrive(r, 27);
      const bad = clone(snapshot(r.w)), saved = state(bad), reader = saved.stations.find(station => station.kind === 'reader')!;
      if (kind === 'owner') reader.owner = 'reader:#missing:BarcodeReader';
      if (kind === 'kind') reader.kind = 'writer';
      if (kind === 'occupant') { reader.occupants[0].id = 999; reader.occupants[0].muRef!.id = 999; }
      if (kind === 'target') {
        const target = (reader.machine as ReturnType<RVBarcodeReader['captureStationState']>).target!;
        (target as { generation: number }).generation = 999;
      }
      if (kind === 'gone-live') { const entry = saved.pending[0]; entry.gone = true; delete entry.muRef; if (entry.kind === 'arrival') entry.doc = null; }
      if (kind === 'deadline') (reader.machine as ReturnType<RVBarcodeReader['captureStationState']>).due = .3;
      if (kind === 'pulse-deadline') (saved.stations.find(station => station.kind === 'writer')!.machine as ReturnType<RVMUDataWriter['captureStationState']>).writtenDue = .03;
      if (kind === 'read-inventory') saved.reads.push('absent-from-prepared-read-set');
      if (kind === 'rng') {
        const rng = part<{ streams: Array<{ id: string; purpose: string }>; pluginPairs: Array<{ id: string; purpose: string }> }>(bad, 'des.rng');
        rng.streams = rng.streams.filter(stream => stream.id !== 'mu.data'); rng.pluginPairs = rng.pluginPairs.filter(stream => stream.id !== 'mu.data');
      }
      if (kind.startsWith('doc-')) {
        const entry = saved.pending.find(item => item.kind === 'arrival')!;
        entry.id = 999; entry.gone = true; delete entry.muRef;
        entry.doc = kind === 'doc-size' ? JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, i) =>
          [`k${String(i).padStart(2, '0')}`, 'é'.repeat(120)]))) : '{ "value": 1 }';
        if (kind === 'doc-size') expect(new TextEncoder().encode(entry.doc).length).toBeGreaterThan(4096);
      }
      if (kind === 'slot-shape') saved.slots[0] = { ...saved.slots[0], unset: true, value: false };
      if (kind === 'slot-limit') {
        const slot = saved.slots.find(item => item.field === 'ValueText')!;
        delete slot.unset; slot.value = 'x'.repeat(4097);
        saved.stations.find(station => station.kind === 'writer')!.inputs.ValueText = slot.value;
      }
      if (kind === 'missing-state') for (const key of ['stations', 'pending', 'seq', 'batchesConsumed', 'reads', 'slots'] as const) delete (saved as Partial<MUDataStationSnapshot>)[key];
      const messages: Record<typeof kind, string> = {
        owner: 'unknown, duplicate or unordered station owner', kind: 'invalid station configuration',
        occupant: 'station MU is not alive', target: 'station MU is not alive', 'gone-live': 'gone station MU is alive',
        deadline: 'station deadline has no matching event', 'pulse-deadline': 'station deadline has no matching event',
        rng: 'des-plugin-stream-missing', 'doc-size': 'noncanonical or oversized historical document',
        'doc-form': 'noncanonical or oversized historical document', 'slot-shape': 'invalid direct slot shadow',
        'slot-limit': 'invalid station input ValueText', 'read-inventory': 'mu-data-snapshot-read-inventory',
        'missing-state': 'missing station inventory after station work',
      };
      rejectUnchanged(r, bad, messages[kind]);
    });

  it('accepts the unchanged 4b inventory without stations and rejects added station state', async () => {
    const w = await stationWorld({ enabled: false, documents: true }); w.start(); w.mu();
    const old = snapshot(w); expect(state(old).stations).toBeUndefined();
    w.runner.restoreFull(clone(old)); equalBytes(bytes(w), JSON.stringify(old));
    const bad = clone(old); state(bad).stations = [{ owner: 'reader:#missing:BarcodeReader' } as MUDataStationSnapshot['stations'][number]];
    const before = bytes(w); expect(() => w.runner.restoreFull(bad)).toThrow('station state without stations'); equalBytes(bytes(w), before, '4b frame after rejected restore');
  });

  it('accepts missing or empty station fields in a pristine run, then rejects them after station work', async () => {
    const r = await rig();
    // Reporting completion changes no station state; the pristine cut is past the runner's completion edge.
    r.w.runner.setEndTime(r.w.runner.endTime);
    expect(r.w.runner.runComplete?.reason).toBe('queue-drained');
    const initial = snapshot(r.w), legacy = clone(initial);
    expect(part<{ completeNotified: boolean }>(initial, 'des.manager').completeNotified).toBe(true);
    expect(state(initial).stations).toHaveLength(2);
    for (const key of ['stations', 'pending', 'seq', 'batchesConsumed', 'reads', 'slots'] as const)
      delete (state(legacy) as Partial<MUDataStationSnapshot>)[key];
    r.w.runner.restoreFull(clone(legacy)); equalBytes(bytes(r.w), JSON.stringify(initial), 'accepted pristine legacy restore');
    const empty = clone(initial);
    Object.assign(state(empty), { stations: [], pending: [], seq: 0, batchesConsumed: 0, reads: [], slots: [] });
    r.w.runner.restoreFull(empty); equalBytes(bytes(r.w), JSON.stringify(initial), 'accepted pristine empty restore');
    arrive(r); r.w.flush(); rejectUnchanged(r, legacy, 'missing station inventory after station work');
  });

  it('rejects capture and restore during reader/writer operations and participant evaluation', async () => {
    const r = await rig({ writer: { Source: 'Counter', TriggerOnEnter: true } }), saved = snapshot(r.w);
    const refused: string[] = []; let outside = false;
    const check = (label: string) => {
      expect(() => snapshot(r.w)).toThrow('mu-data-stations-evaluating');
      expect(() => r.w.runner.restoreFull(clone(saved))).toThrow('mu-data-stations-evaluating'); refused.push(`${outside ? 'outside:' : ''}${label}`);
    };
    const offBusy = listen(r.reader, 'Busy', () => check('reader'));
    const offWritten = listen(r.writer, 'Written', () => check('writer'));
    try {
      arrive(r); r.w.flush();
      r.w.flush(r.writer.captureStationState().writtenDue!);
      // Outside settle the engine operation itself still closes the feature's gate.
      const target = state(snapshot(r.w)).stations.find(station => station.kind === 'reader')!.occupants[0];
      outside = true;
      r.reader.hostArrival(target); r.writer.hostArrival(target);
      outside = false;
      r.w.runner.simEvents.wake('mu.data'); r.w.flush();
    } finally { offBusy(); offWritten(); }
    expect(refused).toContain('reader'); expect(refused).toContain('writer');
    expect(refused).toContain('outside:reader'); expect(refused).toContain('outside:writer');
    expect(() => snapshot(r.w)).not.toThrow();
  });

  it('refuses a held pulse batch at the gate between rounds and permits the completed settle', async () => {
    const r = await rig({ reader: { TriggerOnEnter: false }, writer: { Source: 'Counter' } });
    arrive(r); r.w.flush(); signalBatch(r, { trigger: true }); r.w.flush();
    const due = r.writer.captureStationState().writtenDue!, saved = snapshot(r.w);
    let checks = 0;
    const off = r.w.runner.simEvents.registerEventParticipant('test.held-pulse', 30, {
      readSet: () => [], dueTime: () => null, settle() {
        if (slotFeedbackValue(r.writer, 'Written') === false) {
          expect(() => snapshot(r.w)).toThrow('mu-data-stations-evaluating');
          expect(() => r.w.runner.restoreFull(clone(saved))).toThrow('mu-data-stations-evaluating'); checks++;
        }
        return false;
      },
    });
    r.w.at(due, () => { signalBatch(r, { trigger: false }); signalBatch(r, { trigger: true }); r.w.runner.simEvents.wake('test.held-pulse'); });
    try { r.w.flush(due); } finally { off(); }
    expect(checks).toBe(1); expect(() => snapshot(r.w)).not.toThrow();
  });

  it('retains every batch when reentrant feedback reopens a pulse while an older batch is held', async () => {
    const r = await rig({ reader: { TriggerOnEnter: false }, writer: { Source: 'Signal' } });
    const time = 1e20; expect(time + 1 / 60).toBe(time);
    let rearms = 0, id = -1;
    const edges: unknown[] = [];
    const off = listen(r.writer, 'Written', () => {
      const level = slotFeedbackValue(r.writer, 'Written'); edges.push(level);
      if (level === false && rearms < 2) { rearms++; r.writer.hostTrigger(true); }
    });
    r.w.at(time, () => {
      id = arrive(r).id;
      signalBatch(r, { trigger: true, value: 1 }); signalBatch(r, { trigger: false, value: 2 });
      signalBatch(r, { trigger: true, value: 3 }); signalBatch(r, { trigger: false, value: 4 });
    });
    try { expect(() => r.w.flush(time)).not.toThrow(); } finally { off(); }
    expect(rearms).toBe(2); expect(edges).toEqual([true, false, true, false, true, false, true, false]);
    expect(r.w.store.get(id, 'value')).toBe(3); expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(2);
    expect(state(snapshot(r.w)).batchesConsumed).toBe(4);
    expect(r.w.runner.simEvents.queuedBatches!('mu.data')).toBe(0);
    expect(getProblems().some(problem => problem.code === 'mu-data-stations-overflow')).toBe(false);
  });

  it('discards held batches at a real overflow, retains material across restore and resumes correct presences', async () => {
    const options: Options = { writer: { Source: 'Counter' } };
    const r = await rig(options);
    const time = 1e20; expect(time + 1 / 60).toBe(time);
    let round = 0, id = -1, nextId = -1;
    const off = r.w.runner.simEvents.registerEventParticipant('test.overflow', 30, {
      readSet: () => [], dueTime: () => null, settle() {
        round++;
        if (round === 63) {
          r.writer.hostTrigger(true);
          r.w.subject.releaseMU(r.w.manager.getMU(id)! as ReturnType<World['mu']>);
          nextId = arrive(r, 27).id;
        }
        if (round === 64) expect(() => snapshot(r.w)).toThrow('mu-data-stations-evaluating');
        signalBatch(r, { value: round }); return true;
      },
    });
    r.w.at(time, () => { id = arrive(r).id; r.w.runner.simEvents.wake('test.overflow'); });
    try { expect(() => r.w.flush(time)).not.toThrow(); } finally { off(); }
    expect(round).toBe(64);
    expect(getProblems().filter(problem => problem.code === 'mu-data-stations-overflow')).toHaveLength(1);
    expect(getProblems().some(problem => problem.code === 'des-settle-overflow')).toBe(true);
    const saved = snapshot(r.w); expect(state(saved)).not.toHaveProperty('pendingBatch');
    expect(state(saved).settleOverflowed).toBe(true); expect(state(saved).pending).toHaveLength(4);
    expect(state(saved).pending.every(entry => entry.afterBatch === state(saved).batchesConsumed)).toBe(true);
    expect(state(saved).stations.every(station => station.occupants[0].id === id)).toBe(true);
    // No automatic retry of retained work: a regular wake must break the overflow cycle.
    const host = Reflect.get(r.reader, 'host') as MUDataDESStations;
    expect(host.dueTime(time)).toBeNull();
    expect(saved.eventQueue.some(event => event.action === 'Core.Settle')).toBe(false);
    const b = await rig(options); b.w.runner.restoreFull(clone(saved)); equalBytes(bytes(b.w), JSON.stringify(saved));
    for (const current of [r, b]) {
      current.w.runner.simEvents.wake('mu.data'); current.w.flush(time);
      const resumed = state(snapshot(current.w));
      expect(resumed.pending).toEqual([]); expect(resumed.settleOverflowed).toBeUndefined();
      expect(resumed.stations.every(station => station.occupants.length === 1 && station.occupants[0].id === nextId)).toBe(true);
      expect(slotFeedbackValue(current.reader, 'ReadCount')).toBe(2);
      expect(slotFeedbackValue(current.reader, 'DataInt')).toBe(27); expect(current.w.store.get(nextId, 'value')).toBe(27);
    }
    equalFrames([r, b]);
    r.w.viewer.emit('model-cleared');
    expect(getProblems().some(problem => problem.code === 'mu-data-stations-overflow')).toBe(false);
  });
});
