// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { stationWorld } from './mu-data-des-station-fixture';
import type { MUDataDESStations } from '../../src/features/mu-data-des-stations';

describe('A1: material and signal batch ordering', () => {
  it('applies value 1 before B arrives and value 2 to B, all queued before the first settle', async () => {
    const w = await stationWorld();
    const trigger = w.signal('trigger', false, 'PLCOutputBool'), value = w.signal('value', 0, 'PLCOutputInt');
    w.writer({ TriggerOnEnter: false, Source: 'Signal', Trigger: trigger, ValueInt: value }); w.start();
    const a = w.mu(0), b = w.mu(0); w.subject.acceptMU(a); w.flush();
    const writes: Array<[number, unknown]> = [];
    const off = w.store.onChange((id, _field, written) => writes.push([id, written]));
    w.signalStore.setMany({ trigger: true, value: 1 }, 0);
    // B replaces A between batches; neither occupancy change has been evaluated yet.
    w.subject.releaseMU(a); w.subject.acceptMU(b);
    w.signalStore.set('trigger', false, 0);
    w.signalStore.setMany({ trigger: true, value: 2 }, 0);
    expect(writes).toEqual([]); w.flush(); off();
    expect(writes).toEqual([[a.id, 1], [b.id, 2]]);
    expect(w.store.get(a.id, 'value', a.generation)).toBe(1);
    expect(w.store.get(b.id, 'value', b.generation)).toBe(2);
  });

  it('uses the image preceding a batch for material that precedes that batch', async () => {
    const w = await stationWorld(), value = w.signal('value', 5, 'PLCOutputInt');
    w.writer({ Source: 'Signal', ValueInt: value }); w.start();
    const a = w.mu(0); w.subject.acceptMU(a); w.signalStore.set('value', 99, 0); w.flush();
    expect(w.store.get(a.id, 'value')).toBe(5);
  });
});

describe('delayed arrival causal ordering', () => {
  it('evaluates three zero-duration stations in one event as A X, D X, A Y, D Y, A Z', async () => {
    const w = await stationWorld({ documents: true, processingTime: 0, secondProcessingTime: 0, thirdProcessingTime: 0 });
    const readers = [w.reader(), w.reader({}, w.other), w.reader({}, w.thirdNode!)]; w.start();
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    w.second.nextComponents = [w.third!]; w.third!.previousComponents = [w.second];
    const log: string[] = [];
    for (const [index, reader] of readers.entries()) {
      const name = ['X', 'Y', 'Z'][index], arrival = reader.hostArrival.bind(reader), departure = reader.hostDeparted.bind(reader);
      const a = vi.spyOn(reader, 'hostArrival').mockImplementation(target => { log.push(`A ${name}`); arrival(target); });
      const d = vi.spyOn(reader, 'hostDeparted').mockImplementation((target, t) => { log.push(`D ${name}`); departure(target, t); });
      w.own(() => { a.mockRestore(); d.mockRestore(); });
    }
    const mu = w.mu(17); w.at(0, () => expect(w.subject.acceptMU(mu)).toBe(true));
    expect(w.manager.processUpTo(0, 1).processed).toBe(1);
    expect(log).toEqual([]); w.snapshot(); w.flush();
    expect(log).toEqual(['A X', 'D X', 'A Y', 'D Y', 'A Z']);
    for (const reader of readers) {
      expect(slotFeedbackValue(reader, 'DataInt')).toBe(17); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    }
    const saved = (Reflect.get(readers[0], 'host') as MUDataDESStations).captureSnapshot()!;
    expect(saved.stations.find(s => s.componentKey === w.third!.desId)!.occupants.map(p => [p.id, p.arrivalSeq])).toEqual([[mu.id, 5]]);
    expect(saved.stations.filter(s => s.componentKey !== w.third!.desId).every(s => s.occupants.length === 0)).toBe(true);
  });

  it('orders several writers and readers on one component before its delayed departure', async () => {
    const w = await stationWorld({ documents: true, processingTime: 0 });
    const stations = [w.writer({ extrasKey: 'MUDataWriter_1', Constant: '5' }),
      w.writer({ extrasKey: 'MUDataWriter_2', Constant: '13' }),
      w.reader({ extrasKey: 'BarcodeReader_1' }), w.reader({ extrasKey: 'BarcodeReader_2' })];
    w.start(); w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const host = Reflect.get(stations[0], 'host') as MUDataDESStations, log: string[] = [];
    for (const station of stations) {
      const arrival = station.hostArrival.bind(station);
      const spy = vi.spyOn(station, 'hostArrival').mockImplementation(target => { log.push(station.extrasKey); arrival(target); });
      w.own(() => spy.mockRestore());
    }
    const mu = w.mu(17); w.at(0, () => expect(w.subject.acceptMU(mu)).toBe(true));
    expect(w.manager.processUpTo(0, 1).processed).toBe(1);
    const pending = host.captureSnapshot()!.pending;
    expect(pending.map(p => p.kind)).toEqual(['arrival', 'arrival', 'arrival', 'arrival', 'departure', 'departure', 'departure', 'departure']);
    expect(pending.slice(0, 4).map(p => p.owner.split(':').at(-1))).toEqual(stations.map(s => s.extrasKey));
    w.snapshot(); w.flush();
    expect(log).toEqual(stations.map(s => s.extrasKey)); expect(w.store.get(mu.id, 'value')).toBe(13);
    for (const reader of stations.slice(2)) {
      expect(slotFeedbackValue(reader, 'DataInt')).toBe(13); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    }
    expect(host.captureSnapshot()!.stations.every(s => s.occupants.length === 0)).toBe(true);
  });

  it.each([0, .2])('keeps two delayed visits of the same generation distinct at one time (ReadTime=%s)', async ReadTime => {
    const w = await stationWorld({ documents: true, processingTime: 0 }), reader = w.reader({ ReadTime }); w.start();
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const mu = w.mu(17); w.at(0, () => {
      expect(w.subject.acceptMU(mu)).toBe(true); w.second.releaseMU(mu);
      expect(w.subject.acceptMU(mu)).toBe(true);
    });
    expect(w.manager.processUpTo(0, 1).processed).toBe(1);
    const host = Reflect.get(reader, 'host') as MUDataDESStations;
    expect(host.captureSnapshot()!.pending.map(p => [p.seq, p.kind, p.id, p.generation]))
      .toEqual([[1, 'arrival', mu.id, mu.generation], [2, 'departure', mu.id, mu.generation],
        [3, 'arrival', mu.id, mu.generation], [4, 'departure', mu.id, mu.generation]]);
    w.snapshot(); w.flush();
    if (ReadTime > 0) expect(reader.captureStationState()).toMatchObject({ target: { arrivalSeq: 1 }, targetLost: true });
    expect(host.captureSnapshot()!.stations[0].occupants).toEqual([]);
    w.flush(.2);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(ReadTime === 0 ? 2 : 1);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(ReadTime === 0);
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(ReadTime > 0);
  });

  it('keeps a delayed arrival behind its departure when a hook writes a read signal between them', async () => {
    const w = await stationWorld({ documents: true, processingTime: 0 }), value = w.signal('watched', 5, 'PLCOutputInt');
    const writer = w.writer({ Source: 'Signal', ValueInt: value }), reader = w.reader(); w.start();
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    w.own(w.runner.simEvents.onMuDeparted!('test.batch-boundary', event => {
      if (event.componentKey === w.subject.desId) w.signalStore.set('watched', 99, 0);
    }));
    const mu = w.mu(17); w.at(0, () => expect(w.subject.acceptMU(mu)).toBe(true));
    expect(w.manager.processUpTo(0, 1).processed).toBe(1);
    const host = Reflect.get(writer, 'host') as MUDataDESStations;
    expect(host.captureSnapshot()!.pending.map(p => [p.kind, p.afterBatch]))
      .toEqual([['departure', 0], ['departure', 0], ['arrival', 1], ['arrival', 1]]);
    w.snapshot(); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(99); expect(slotFeedbackValue(reader, 'DataInt')).toBe(99);
    expect(host.captureSnapshot()!.stations.map(s => s.occupants.map(p => p.arrivalSeq))).toEqual([[4], [3]]);
  });

  it('reorders gone entries while reading their retired document and skipping the writer after ID reuse', async () => {
    const w = await stationWorld({ documents: true, processingTime: 0, sink: true });
    const writer = w.writer({ Source: 'Counter', CounterStart: 5 }), reader = w.reader(); w.start();
    const mu = w.mu(17); w.at(0, () => expect(w.subject.acceptMU(mu)).toBe(true));
    expect(w.manager.processUpTo(0, 1).processed).toBe(1);
    const host = Reflect.get(reader, 'host') as MUDataDESStations, pending = host.captureSnapshot()!.pending;
    expect(pending.map(p => [p.kind, p.gone, p.doc])).toEqual([
      ['arrival', true, '{"value":17}'], ['arrival', true, '{"value":17}'],
      ['departure', true, undefined], ['departure', true, undefined],
    ]);
    w.snapshot(); const reused = w.mu(99); expect(reused.id).toBe(mu.id); expect(reused.generation).toBe(mu.generation + 1);
    w.flush(); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true); expect(slotFeedbackValue(reader, 'DataInt')).toBe(17);
    expect(writer.captureStationState().counter).toBe(5); expect(slotFeedbackValue(writer, 'Written')).toBe(false);
    expect(w.store.get(reused.id, 'value')).toBe(99); expect(host.captureSnapshot()!.stations.every(s => s.occupants.length === 0)).toBe(true);
  });
});

describe('A2: one read belongs to one presence', () => {
  it.each([.2, .1])('ignores B and completes A with departure at %s', async departure => {
    const w = await stationWorld(), reader = w.reader({ ReadTime: .2 }); w.start();
    const a = w.mu(11), b = w.mu(22); w.subject.acceptMU(a); w.flush();
    w.at(.05, () => { expect(w.subject.acceptMU(b)).toBe(true); });
    w.at(.075, () => w.subject.releaseMU(b)); w.flush(.075);
    expect(reader.captureStationState().targetLost).toBe(false);
    w.at(departure, () => w.subject.releaseMU(a)); w.flush(.2);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(departure === .2);
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(departure < .2);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    if (departure === .2) expect(slotFeedbackValue(reader, 'DataInt')).toBe(11);
  });

  it('keeps targetLost for the first presence when the same generation re-enters', async () => {
    const w = await stationWorld(), reader = w.reader({ ReadTime: .2 }); w.start();
    const a = w.mu(); w.subject.acceptMU(a); w.flush(); const first = reader.captureStationState().target;
    w.at(.1, () => { w.subject.releaseMU(a); expect(w.subject.acceptMU(a)).toBe(true); }); w.flush(.1);
    expect(reader.captureStationState().target).toEqual(first);
    expect(reader.captureStationState().targetLost).toBe(true);
    w.flush(.2); expect(slotFeedbackValue(reader, 'NoRead')).toBe(true);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it.each([0, .2])('orders same-time arrival and departure with ReadTime=%s', async ReadTime => {
    const w = await stationWorld(), reader = w.reader({ ReadTime }); w.start();
    const mu = w.mu(41); w.subject.acceptMU(mu); w.subject.releaseMU(mu); w.flush();
    if (ReadTime > 0) expect(reader.captureStationState().targetLost).toBe(true);
    w.flush(.2);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(ReadTime === 0);
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(ReadTime > 0);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it('does not target an MU whose departure precedes the signal trigger', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const reader = w.reader({ TriggerOnEnter: false, Trigger: trigger }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.subject.releaseMU(mu);
    w.signalStore.set('trigger', true, 0); w.flush();
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(true); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });
});
