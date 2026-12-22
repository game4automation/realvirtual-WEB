// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { slotCommand, slotFeedbackSource, slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import {
  BarcodeReaderRuntime, RVBarcodeReader, installBarcodeReaderRuntime, uninstallBarcodeReaderRuntime,
} from '../src/core/engine/rv-barcode-reader';
import {
  MUDataWriterRuntime, RVMUDataWriter, installMUDataWriterRuntime, uninstallMUDataWriterRuntime,
} from '../src/core/engine/rv-mu-data-writer';
import { continuousStationHost, type StationHost, type StationTarget } from '../src/core/engine/rv-mu-data-station-host';
import { RngStreamHandle } from '../src/core/rv-rng-streams';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  resetProblemsForTests();
});

const a: StationTarget = { id: 10, generation: 2, arrivalSeq: 1 };
const b: StationTarget = { id: 11, generation: 2, arrivalSeq: 2 };
const samePresence = (x: StationTarget, y: StationTarget) => x.id === y.id
  && x.generation === y.generation && x.arrivalSeq === y.arrivalSeq;

class TestHost implements StationHost {
  readonly synchronousTriggers = false;
  time = 3;
  draws = 0;
  draw = 0.25;
  readonly bindings = new Set<object>();
  readonly occupants = new Map<object, StationTarget[]>();
  readonly inputs = new Map<object, Map<string, SignalValue>>();
  readonly dues: Array<{ station: object; t: number }> = [];
  bound(station: object): boolean { return this.bindings.has(station); }
  current(station: object): StationTarget | null { return this.occupants.get(station)?.[0] ?? null; }
  alive(_station: object, target: StationTarget): boolean { return !target.gone; }
  present(station: object, target: StationTarget): boolean {
    return this.occupants.get(station)?.some(other => samePresence(target, other)) ?? false;
  }
  now(): number { return this.time; }
  scheduleDue(station: object, t: number): void { this.dues.push({ station, t }); }
  read(station: object, field: string, _address: string | null): SignalValue | undefined {
    return this.inputs.get(station)?.get(field);
  }
  random(_station: object): number { this.draws++; return this.draw; }
  input(station: object, field: string, value: SignalValue): void {
    let inputs = this.inputs.get(station);
    if (!inputs) { inputs = new Map(); this.inputs.set(station, inputs); }
    inputs.set(field, value);
  }
  enter(station: object, target: StationTarget): void {
    const occupants = this.occupants.get(station) ?? [];
    occupants.push(target); this.occupants.set(station, occupants);
  }
  leave(station: object, target: StationTarget): void {
    this.occupants.set(station, (this.occupants.get(station) ?? []).filter(other => !samePresence(target, other)));
  }
}

function world(opts: { continuous?: boolean; sensor?: boolean } = {}) {
  const scene = new Scene(), root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const registry = new NodeRegistry(); registry.registerNode('Cell', root);
  const signalStore = new SignalStore(), store = new MUDataStore();
  const reapply = new SignalReapplyRegistry(), events = {};
  const readers = new BarcodeReaderRuntime({ store, active: true });
  const writers = new MUDataWriterRuntime({ store, active: true }, () => 17);
  installBarcodeReaderRuntime(events, readers); installMUDataWriterRuntime(events, writers);
  const host = new TestHost();
  if (!opts.continuous) { readers.useHost(host); writers.useHost(host); }
  const context = { registry, signalStore, scene, root, events, reapply } as unknown as ComponentContext;
  let nodeSeq = 0;
  function node(): Object3D {
    const node = new Object3D(); node.name = `Station${++nodeSeq}`; root.add(node);
    registry.registerNode(`Cell/${node.name}`, node); return node;
  }
  let sensor: RVSensor | null = null;
  if (opts.sensor || opts.continuous) {
    const detector = node();
    sensor = new RVSensor(detector, AABB.fromHalfSize(detector, new Vector3(0.5, 0.5, 0.5)));
    sensor.UseRaycast = false;
    registry.register('Sensor', registry.getPathForNode(detector)!, sensor);
  }
  function reader(config: Partial<RVBarcodeReader> = {}): RVBarcodeReader {
    const station = new RVBarcodeReader(node()); host.bindings.add(station);
    Object.assign(station, { Sensor: sensor, Field: 'value', ReadTime: 0.2, TriggerOnEnter: true }, config);
    station.init(context); return station;
  }
  function writer(config: Partial<RVMUDataWriter> = {}): RVMUDataWriter {
    const station = new RVMUDataWriter(node()); host.bindings.add(station);
    Object.assign(station, { Sensor: sensor, Field: 'count', Source: 'Counter', CounterStart: 4 }, config);
    station.init(context); return station;
  }
  function signal(name: string, initial: SignalValue, type: string): string {
    const path = `Cell/${name}`; signalStore.register(name, path, initial, type); return path;
  }
  function initialize(id: number, value = 7, generation = 2): void {
    if (!opts.continuous) store.track({ id, generation });
    store.initialize(id, { Fields: [], Data: JSON.stringify({ value, count: 0, weight: 0.5, flag: false, text: 'old' }) });
  }
  initialize(a.id); initialize(b.id, 99);
  cleanups.push(() => {
    readers.clear(); writers.clear();
    uninstallBarcodeReaderRuntime(events, readers); uninstallMUDataWriterRuntime(events, writers);
    sensor?.dispose(); store.clearModel(); signalStore.clear();
  });
  return { host, readers, writers, reader, writer, sensor, signal, initialize, signalStore, store, reapply };
}

const feedback = (station: object, field: string) => slotFeedbackValue(station, field);

describe('station host: reader', () => {
  it('reads without a Sensor, completes zero time inline and schedules a positive duration once', () => {
    const h = world(), instant = h.reader({ ReadTime: 0 });
    h.host.enter(instant, a); instant.hostArrival(a);
    expect(feedback(instant, 'ReadOK')).toBe(true);
    expect(feedback(instant, 'DataInt')).toBe(7);
    expect(feedback(instant, 'Busy')).toBe(false);
    expect(h.host.dues).toEqual([]);
    const delayed = h.reader(); h.host.enter(delayed, a); delayed.hostArrival(a);
    expect(h.host.dues).toEqual([{ station: delayed, t: 3.2 }]);
    delayed.hostDue(3.1); h.readers.update(100);
    expect(feedback(delayed, 'Busy')).toBe(true);
    h.host.time = 3.2; delayed.hostDue(3.2);
    expect(feedback(delayed, 'ReadOK')).toBe(true);
    expect(feedback(delayed, 'ReadCount')).toBe(1);
    delayed.hostDue(3.2); expect(feedback(delayed, 'ReadCount')).toBe(1);
    expect(getProblems()).toEqual([]);
  });

  it('completes inline when adding ReadTime cannot advance the host time', () => {
    const h = world(), reader = h.reader(); h.host.time = 2 ** 53;
    h.host.enter(reader, a); reader.hostArrival(a);
    expect(feedback(reader, 'ReadOK')).toBe(true); expect(h.host.dues).toEqual([]);
  });

  it.each([3.2, 3.3])('finishes before removing the target at t=%s, including equality', time => {
    const h = world(), reader = h.reader(); h.host.enter(reader, a); reader.hostArrival(a);
    h.host.time = time; reader.hostDeparted(a, time); h.host.leave(reader, a);
    expect(feedback(reader, 'ReadOK')).toBe(true);
    expect(feedback(reader, 'ReadCount')).toBe(1);
    reader.hostDue(time); expect(feedback(reader, 'ReadCount')).toBe(1);
  });

  it('latches targetLost before due and never substitutes a reentry of the same generation', () => {
    const h = world(), reader = h.reader(); h.host.enter(reader, a); reader.hostArrival(a);
    h.host.time = 3.1; reader.hostDeparted(a, 3.1); h.host.leave(reader, a);
    expect(reader.captureStationState().targetLost).toBe(true);
    const again = { ...a, arrivalSeq: 3 }; h.host.enter(reader, again); reader.hostArrival(again);
    expect(h.host.draws).toBe(1); expect(h.host.dues).toHaveLength(1);
    reader.hostDue(3.2);
    expect(feedback(reader, 'NoRead')).toBe(true); expect(feedback(reader, 'ReadCount')).toBe(1);
  });

  it('ignores other MUs, generations and arrival sequences, and ignores starts while reading', () => {
    const h = world(), reader = h.reader(); h.host.enter(reader, a); reader.hostArrival(a);
    for (const other of [b, { ...a, generation: 3 }, { ...a, arrivalSeq: 9 }]) {
      h.host.enter(reader, other); reader.hostArrival(other); reader.hostTrigger(true);
      reader.hostDeparted(other, 3.1); h.host.leave(reader, other);
    }
    expect(reader.captureStationState().targetLost).toBe(false);
    expect(h.host.draws).toBe(1); expect(h.host.dues).toHaveLength(1);
    reader.hostDue(3.2); expect(feedback(reader, 'DataInt')).toBe(7);
    expect(feedback(reader, 'ReadCount')).toBe(1);
  });

  it.each([0, 100])('draws exactly once per accepted read at NoReadRate=%s', NoReadRate => {
    const h = world(), reader = h.reader({ ReadTime: 0, NoReadRate }); h.host.enter(reader, a);
    reader.hostArrival(a); reader.hostTrigger(true);
    expect(h.host.draws).toBe(2); expect(feedback(reader, 'ReadCount')).toBe(2);
    expect(feedback(reader, 'ReadOK')).toBe(NoReadRate === 0);
    expect(feedback(reader, 'NoRead')).toBe(NoReadRate === 100);
    h.host.bindings.delete(reader); reader.hostTrigger(true);
    expect(h.host.draws).toBe(2); expect(feedback(reader, 'ReadCount')).toBe(2);
  });

  it('reads a retired zero-time target from its document even after ID reuse', () => {
    const h = world(), reader = h.reader({ ReadTime: 0 });
    const gone = { ...a, gone: true, doc: { value: 42 } };
    h.store.delete(a.id); h.initialize(a.id, 999, 3);
    reader.hostArrival(gone);
    expect(feedback(reader, 'DataInt')).toBe(42); expect(feedback(reader, 'ReadOK')).toBe(true);
    reader.ReadTime = 0.2; reader.hostArrival(gone); reader.hostDue(3.2);
    expect(feedback(reader, 'NoRead')).toBe(true); expect(h.host.draws).toBe(2);
  });
});

describe('station host: synchronous paths and inputs', () => {
  it.each(['direct', 'signal'] as const)('mutes sensor and %s triggers but tracks their level and preserves replay', kind => {
    const h = world({ sensor: true });
    const trigger = kind === 'signal' ? h.signal('Trigger', false, 'PLCOutputBool') : null;
    const reader = h.reader({ ReadTime: 0, Trigger: trigger }), writer = h.writer({ Trigger: trigger });
    const mu = new RVMovingUnit(new Object3D(), 'source', new Vector3(0.05, 0.05, 0.05));
    cleanups.push(() => mu.dispose()); h.initialize(mu.id); h.sensor!.checkOverlap([mu]);
    const command = (level: boolean) => {
      if (trigger) h.signalStore.setByPath(trigger, level);
      else for (const station of [reader, writer]) slotCommand(station, 'Trigger', level);
    };
    command(true);
    expect(reader.captureStationState().triggerLevel).toBe(true);
    expect(writer.captureStationState().triggerLevel).toBe(true);
    expect(feedback(reader, 'ReadCount')).toBe(0); expect(feedback(writer, 'Written')).toBe(false);
    expect(h.store.get(mu.id, ['count'])).toBe(0); expect(h.host.draws).toBe(0);
    h.reapply.reapplyAll(); command(false);
    expect(reader.captureStationState().triggerLevel).toBe(false);
    expect(writer.captureStationState().triggerLevel).toBe(false);
    h.host.enter(reader, a); h.host.enter(writer, a);
    h.host.input(reader, 'Trigger', true); h.host.input(writer, 'Trigger', true);
    reader.hostTrigger(); writer.hostTrigger();
    expect(feedback(reader, 'ReadCount')).toBe(1); expect(feedback(writer, 'Written')).toBe(true);
    expect(h.store.get(a.id, ['count'])).toBe(4);
  });

  it.each([
    ['value', 'ValueInt', 19, -1], ['weight', 'ValueFloat', 2.75, -1],
    ['flag', 'ValueBool', true, false], ['text', 'ValueText', 'from image', 'live'],
  ] as const)('reads %s from host.read(%s), with a different live slot value', (Field, field, value, live) => {
    const h = world(), writer = h.writer({ Field, Source: 'Signal' });
    h.host.enter(writer, a); slotCommand(writer, field, live); h.host.input(writer, field, value);
    writer.hostArrival(a);
    expect(h.store.get(a.id, [Field])).toBe(value);
    expect(feedback(writer, 'Written')).toBe(true);
  });

  it('takes SimTime from the host instead of the continuous simulation clock', () => {
    const h = world(), writer = h.writer({ Field: 'weight', Source: 'SimTime' });
    h.host.enter(writer, a); writer.hostArrival(a);
    expect(h.store.get(a.id, ['weight'])).toBe(3);
  });
});

describe('station host: writer pulse', () => {
  it('schedules 1/60 s, extends accepted writes and preserves the pulse after rejection', () => {
    const h = world(), writer = h.writer(); h.host.enter(writer, a); writer.hostArrival(a);
    expect(h.store.get(a.id, ['count'])).toBe(4);
    expect(feedback(writer, 'Written')).toBe(true);
    expect(h.host.dues).toEqual([{ station: writer, t: 3 + 1 / 60 }]);
    h.writers.update(); expect(feedback(writer, 'Written')).toBe(true);
    h.host.time = 3.01; writer.hostTrigger(true);
    expect(h.host.dues.at(-1)).toEqual({ station: writer, t: 3.01 + 1 / 60 });
    expect(h.store.get(a.id, ['count'])).toBe(5);
    const pulse = writer.captureStationState();
    writer.Source = 'Constant'; writer.Constant = 'not a number'; writer.hostTrigger(true);
    expect(writer.captureStationState()).toEqual(pulse); expect(h.host.dues).toHaveLength(2);
    writer.hostDue(3 + 1 / 60); expect(feedback(writer, 'Written')).toBe(true);
    writer.hostDue(3.01 + 1 / 60); expect(feedback(writer, 'Written')).toBe(false);
    expect(writer.captureStationState().writtenDue).toBeNull();
  });

  it('ends the old pulse before a new write at the same time, producing two edges', () => {
    const h = world(), writer = h.writer(); h.host.enter(writer, a); writer.hostArrival(a);
    const edges: boolean[] = [];
    const source = slotFeedbackSource(writer, 'Written')!;
    source.addFeedbackListener(() => edges.push(source.readFeedbackSlot('Written') === true));
    h.host.time = 3 + 1 / 60; writer.hostDue(h.host.time);
    expect(edges).toEqual([false]);
    writer.hostTrigger(true);
    expect(edges).toEqual([false, true]);
    expect(writer.captureStationState().writtenDue).toBe(h.host.time + 1 / 60);
  });

  it('skips gone targets without changing the reused document, counter or pulse', () => {
    const h = world(), writer = h.writer(); h.host.enter(writer, a); writer.hostArrival(a);
    const before = writer.captureStationState(), doc = h.store.snapshot();
    writer.hostArrival({ ...a, gone: true, doc: { count: 200 } });
    expect(writer.captureStationState()).toEqual(before);
    expect(h.store.snapshot()).toEqual(doc); expect(h.host.dues).toHaveLength(1);
    expect(getProblems()).toEqual([]);
  });
});

describe('station host: state and lifetime', () => {
  it.each(['idle', 'reading', 'lost'] as const)('roundtrips %s state through fresh stations without any publication or work', phase => {
    const h = world();
    const reader = h.reader({ ReadTime: 0, Busy: h.signal('Busy', false, 'PLCInputBool'),
      DataInt: h.signal('DataInt', 0, 'PLCInputInt') });
    const writer = h.writer({ Written: h.signal('Written', false, 'PLCInputBool') });
    h.host.enter(reader, a); h.host.enter(writer, a);
    reader.hostTrigger(true); writer.hostTrigger(true);
    if (phase !== 'idle') {
      reader.ReadTime = 0.2; reader.NoReadRate = 100; reader.hostTrigger(true);
      if (phase === 'lost') { reader.hostDeparted(a, 3.1); h.host.leave(reader, a); }
    }
    const readerBytes = JSON.stringify(reader.captureStationState());
    const writerBytes = JSON.stringify(writer.captureStationState());
    const fresh = world();
    const restoredReader = fresh.reader({ ReadTime: 0.2, Busy: fresh.signal('Busy', false, 'PLCInputBool'),
      DataInt: fresh.signal('DataInt', 0, 'PLCInputInt') });
    const restoredWriter = fresh.writer({ Written: fresh.signal('Written', false, 'PLCInputBool') });
    const writes = vi.spyOn(fresh.signalStore, 'setByPath');
    const rng = vi.spyOn(RngStreamHandle.prototype, 'next');
    const dues = fresh.host.dues.length, draws = fresh.host.draws;
    let changes = 0, problems = 0;
    for (const [station, fields] of [[restoredReader, ['Busy', 'ReadOK', 'DataInt']], [restoredWriter, ['Written']]] as const) {
      for (const field of fields) slotFeedbackSource(station, field)!.addFeedbackListener(() => changes++);
    }
    const offProblems = subscribeProblems(() => problems++); cleanups.push(offProblems);
    restoredReader.restoreStationState(JSON.parse(readerBytes));
    restoredWriter.restoreStationState(JSON.parse(writerBytes));
    expect(JSON.stringify(restoredReader.captureStationState())).toBe(readerBytes);
    expect(JSON.stringify(restoredWriter.captureStationState())).toBe(writerBytes);
    expect(feedback(restoredReader, 'Busy')).toBe(phase !== 'idle');
    expect(feedback(restoredReader, 'DataInt')).toBe(7); expect(feedback(restoredWriter, 'Written')).toBe(true);
    expect(writes).not.toHaveBeenCalled(); expect(rng).not.toHaveBeenCalled();
    expect(fresh.host.dues).toHaveLength(dues); expect(fresh.host.draws).toBe(draws);
    expect(changes).toBe(0); expect(problems).toBe(0);
  });

  it('continues a restored read and counter/pulse with the same outputs as the original', () => {
    const h = world(), reader = h.reader(), writer = h.writer();
    h.host.enter(reader, a); h.host.enter(writer, a); reader.hostTrigger(true); writer.hostTrigger(true);
    const fresh = world(), nextReader = fresh.reader(), nextWriter = fresh.writer();
    fresh.host.enter(nextReader, a); fresh.host.enter(nextWriter, a);
    nextReader.restoreStationState(JSON.parse(JSON.stringify(reader.captureStationState())));
    nextWriter.restoreStationState(JSON.parse(JSON.stringify(writer.captureStationState())));
    for (const [r, w] of [[reader, writer], [nextReader, nextWriter]]) {
      w.hostDue(3 + 1 / 60); r.hostDue(3.2); w.hostTrigger(true);
    }
    expect(JSON.stringify(nextReader.captureStationState())).toBe(JSON.stringify(reader.captureStationState()));
    expect(JSON.stringify(nextWriter.captureStationState())).toBe(JSON.stringify(writer.captureStationState()));
    expect(fresh.store.get(a.id, ['count'])).toBe(h.store.get(a.id, ['count']));
  });

  it('restores the successful-path policy before the next value changes type', () => {
    const h = world(), reader = h.reader({ ReadTime: 0 });
    h.host.enter(reader, a); reader.hostTrigger(true);
    const fresh = world(), restored = fresh.reader({ ReadTime: 0 }); fresh.host.enter(restored, a);
    restored.restoreStationState(JSON.parse(JSON.stringify(reader.captureStationState())));
    for (const [station, store] of [[reader, h.store], [restored, fresh.store]] as const) {
      store.set(a.id, ['value'], true); station.hostTrigger(true);
      expect(feedback(station, 'DataInt')).toBe(0);
      expect(feedback(station, 'DataFloat')).toBe(0);
      expect(feedback(station, 'DataBool')).toBe(true);
    }
    expect(JSON.stringify(restored.captureStationState())).toBe(JSON.stringify(reader.captureStationState()));
  });

  it('exposes registration order and resets reads and pulses on host installation and release', () => {
    const h = world(), r1 = h.reader(), r2 = h.reader(), w1 = h.writer(), w2 = h.writer();
    expect(h.readers.stations).toEqual([r1, r2]); expect(h.writers.stations).toEqual([w1, w2]);
    h.host.enter(r1, a); h.host.enter(w1, a); r1.hostArrival(a); w1.hostArrival(a);
    const replacement = new TestHost(); replacement.bindings.add(r1); replacement.bindings.add(w1);
    const offReader = h.readers.useHost(replacement), offWriter = h.writers.useHost(replacement);
    expect(h.readers.host).toBe(replacement); expect(h.writers.host).toBe(replacement);
    expect(feedback(r1, 'Busy')).toBe(false); expect(feedback(w1, 'Written')).toBe(false);
    replacement.enter(r1, a); replacement.enter(w1, a); r1.hostArrival(a); w1.hostArrival(a);
    offReader(); offWriter(); offReader(); offWriter();
    expect(h.readers.host).toBe(h.host); expect(h.writers.host).toBe(h.host);
    expect(feedback(r1, 'Busy')).toBe(false); expect(feedback(w1, 'Written')).toBe(false);
    r2.dispose(); w2.dispose();
    expect(h.readers.stations).toEqual([r1]); expect(h.writers.stations).toEqual([w1]);
    expect(replacement.dues).toHaveLength(2);
  });
});

it('keeps the continuous sensor-entry, twelve-tick read and tick-start writer pulse outputs', () => {
  const h = world({ continuous: true });
  expect(h.readers.host).toBe(continuousStationHost); expect(h.writers.host).toBe(continuousStationHost);
  const writer = h.writer({ Written: h.signal('Written', false, 'PLCInputBool') });
  const reader = h.reader({ Field: 'count', Busy: h.signal('Busy', false, 'PLCInputBool'),
    ReadOK: h.signal('ReadOK', false, 'PLCInputBool'), DataInt: h.signal('DataInt', 0, 'PLCInputInt') });
  const mu = new RVMovingUnit(new Object3D(), 'source', new Vector3(0.05, 0.05, 0.05));
  cleanups.push(() => mu.dispose()); h.initialize(mu.id);
  const snapshots: unknown[] = [];
  const record = () => snapshots.push([
    h.store.get(mu.id, ['count']), feedback(writer, 'Written'), feedback(reader, 'Busy'),
    feedback(reader, 'ReadOK'), feedback(reader, 'DataInt'), feedback(reader, 'ReadCount'),
  ]);
  record(); h.sensor!.checkOverlap([mu]); record();
  h.writers.update(); h.readers.update(1 / 60); record();
  for (let i = 0; i < 10; i++) h.readers.update(1 / 60);
  record(); h.readers.update(1 / 60); record();
  expect(snapshots).toEqual([
    [0, false, false, false, 0, 0], [4, true, true, false, 0, 0],
    [4, false, true, false, 0, 0], [4, false, true, false, 0, 0], [4, false, false, true, 4, 1],
  ]);
  expect(h.signalStore.getByPath(writer.Written!)).toBe(false);
  expect(h.signalStore.getByPath(reader.DataInt!)).toBe(4);
  const restoreReader = h.readers.useHost(h.host), restoreWriter = h.writers.useHost(h.host);
  restoreReader(); restoreWriter();
  expect(h.readers.host).toBe(continuousStationHost); expect(h.writers.host).toBe(continuousStationHost);

  // A live target can reach the trigger before the sensor's detection list does.
  const detected = vi.spyOn(h.sensor!, 'getDetectedMU').mockReturnValue(null);
  reader.ReadTime = 0.2;
  for (const state of ['markedForRemoval', 'logicalLifecycleEnded', 'alive'] as const) {
    h.readers.reset(); h.writers.reset(); h.initialize(mu.id);
    mu.markedForRemoval = state === 'markedForRemoval';
    mu.logicalLifecycleEnded = state === 'logicalLifecycleEnded';
    h.sensor!.occupiedMU = mu;
    detected.mockClear();
    for (const station of [reader, writer]) {
      slotCommand(station, 'Trigger', false); slotCommand(station, 'Trigger', true);
    }
    expect(detected).not.toHaveBeenCalled();
    expect(reader.captureStationState().targetLost).toBe(state !== 'alive');
    expect(feedback(reader, 'Busy')).toBe(true);
    expect(feedback(writer, 'Written')).toBe(state === 'alive');
    expect(h.store.get(mu.id, ['count'])).toBe(state === 'alive' ? 4 : 0);
    expect(getProblems().map(problem => problem.code)).toEqual(state === 'alive' ? [] : ['mu-data-no-mu']);
    h.readers.update(0.2);
    expect(detected).toHaveBeenCalled();
    expect(feedback(reader, 'NoRead')).toBe(true);
    expect(reader.captureStationState().targetLost).toBe(true);
  }
  mu.markedForRemoval = false; mu.logicalLifecycleEnded = false;
});
