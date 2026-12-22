// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { stationWorld } from './mu-data-des-station-fixture';
import { getProblems } from '../../src/core/hmi/problems-store';
import { slotCommand, slotNeutralize, slotFeedbackSource, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { RngStreamHandle } from '../../src/core/rv-rng-streams';

describe('DES station host through the real feature', () => {
  it.each(['Station', 'Conveyor'] as const)('writes before reading at the %s arrival point', async kind => {
    const w = await stationWorld({ kind }), writer = w.writer(), reader = w.reader(); w.start();
    const mu = w.mu(); expect(w.subject.acceptMU(mu)).toBe(true);
    expect(w.store.get(mu.id, 'value', mu.generation)).toBe(3);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    w.flush(kind === 'Conveyor' ? 10 : 0);
    expect(w.store.get(mu.id, 'value', mu.generation)).toBe(9);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(slotFeedbackValue(reader, 'Busy')).toBe(false);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(writer.captureStationState().counter).toBe(1);
    expect(getProblems().some(p => p.code === 'mu-data-des-stations-unsupported')).toBe(false);
  });

  it.each([0, 1e9])('completes a decimal read at its exact deadline after t=%s', async start => {
    const w = await stationWorld(), reader = w.reader({ ReadTime: .2 }); w.start();
    const times: number[] = [];
    slotFeedbackSource(reader, 'ReadOK')!.addFeedbackListener(() => {
      if (slotFeedbackValue(reader, 'ReadOK')) times.push(w.manager.currentTime);
    });
    const mu = w.mu(); w.at(start, () => expect(w.subject.acceptMU(mu)).toBe(true)); w.flush(start);
    expect(reader.captureStationState().due).toBe(start + .2);
    expect(slotFeedbackValue(reader, 'Busy')).toBe(true);
    w.plugin.onFixedUpdatePost(100); w.viewer.emit('simulation-tick-start', undefined);
    expect(slotFeedbackValue(reader, 'Busy')).toBe(true);
    w.flush(start + .2 - .00001); expect(times).toEqual([]);
    w.flush(start + .2); expect(times).toEqual([start + .2]);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(3);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it('addresses the oldest presence with a signal trigger', async () => {
    const w = await stationWorld();
    const trigger = w.signal('trigger', false, 'PLCOutputBool');
    const reader = w.reader({ TriggerOnEnter: false, Trigger: trigger }); w.start();
    const a = w.mu(17), b = w.mu(29);
    expect(w.subject.acceptMU(a)).toBe(true); expect(w.subject.acceptMU(b)).toBe(true); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush();
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(17);
    w.subject.releaseMU(a); w.signalStore.set('trigger', false, 0); w.signalStore.set('trigger', true, 0); w.flush();
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(29);
  });

  it('binds TriggerOnEnter to the new MU while an older MU is still present', async () => {
    const w = await stationWorld();
    w.writer({ Source: 'Counter', CounterStart: 4 }); const reader = w.reader(); w.start();
    const a = w.mu(12), b = w.mu(13); w.subject.acceptMU(a); w.flush();
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(4);
    w.at(.005, () => expect(w.subject.acceptMU(b)).toBe(true)); w.flush(.005);
    expect(w.store.get(a.id, 'value')).toBe(4); expect(w.store.get(b.id, 'value')).toBe(5);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(5); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(2);
  });

  it('extends accepted pulses, retains rejected pulses, then ends and restarts in distinct rounds', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const writer = w.writer({ TriggerOnEnter: false, Trigger: trigger, Source: 'Counter', CounterStart: 4 });
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    const edges: Array<{ level: unknown; t: number }> = [];
    slotFeedbackSource(writer, 'Written')!.addFeedbackListener(() => edges.push({
      level: slotFeedbackValue(writer, 'Written'), t: w.manager.currentTime,
    }));
    w.signalStore.set('trigger', true, 0); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(4);
    w.at(.01, () => { w.signalStore.set('trigger', false, 0); w.signalStore.set('trigger', true, 0); }); w.flush(.01);
    const due = .01 + 1 / 60;
    expect(writer.captureStationState().writtenDue).toBe(due);
    expect(w.store.get(mu.id, 'value')).toBe(5);
    w.at(.02, () => {
      writer.Source = 'Constant'; writer.Constant = 'invalid'; writer.reapplyConfig();
      w.signalStore.set('trigger', false, 0); w.signalStore.set('trigger', true, 0);
    }); w.flush(.02);
    expect(writer.captureStationState().writtenDue).toBe(due);
    w.at(due, () => {
      writer.Source = 'Counter'; writer.reapplyConfig();
      w.signalStore.set('trigger', false, 0); w.signalStore.set('trigger', true, 0);
      w.runner.simEvents.wake('test.pulse-observer');
    });
    const rounds: unknown[][] = [];
    const off = w.runner.simEvents.registerEventParticipant('test.pulse-observer', 30, {
      readSet: () => [], dueTime: () => null,
      settle: () => { rounds.push(edges.map(edge => edge.level)); return rounds.length < 3; },
    });
    w.flush(due); off();
    expect(edges).toEqual([{ level: true, t: 0 }, { level: false, t: due }, { level: true, t: due }]);
    expect(rounds).toContainEqual([true, false]); expect(rounds).toContainEqual([true, false, true]);
    expect(w.store.get(mu.id, 'value')).toBe(6);
    expect(writer.captureStationState().writtenDue).toBe(due + 1 / 60);
  });

  it.each([0, 100])('takes exactly one named-stream draw for an accepted read at NoReadRate=%s', async NoReadRate => {
    const w = await stationWorld(), reader = w.reader({ NoReadRate }); w.start();
    const next = vi.spyOn(RngStreamHandle.prototype, 'next');
    try {
      const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
      expect(next).toHaveBeenCalledTimes(1);
      expect(slotFeedbackValue(reader, 'ReadOK')).toBe(NoReadRate === 0);
      expect(slotFeedbackValue(reader, 'NoRead')).toBe(NoReadRate === 100);
      expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    } finally { next.mockRestore(); }
  });

  it('ends a pulse one round before a single rising edge starts the next pulse', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const writer = w.writer({ Source: 'Counter', TriggerOnEnter: false, Trigger: trigger }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush();
    w.signalStore.set('trigger', false, 0); w.flush();
    const due = writer.captureStationState().writtenDue!, rounds: Array<[unknown, number | null]> = [];
    const off = w.runner.simEvents.registerEventParticipant('test.pulse-round', 30, {
      readSet: () => [], dueTime: () => null,
      settle: () => {
        rounds.push([slotFeedbackValue(writer, 'Written'), writer.captureStationState().writtenDue]);
        return rounds.length < 2;
      },
    });
    w.at(due, () => { w.signalStore.set('trigger', true, 0); w.runner.simEvents.wake('test.pulse-round'); });
    w.flush(due); off();
    expect(rounds).toEqual([[false, null], [true, due + 1 / 60]]);
    expect(w.store.get(mu.id, 'value')).toBe(2);
  });

  it('preserves writer-before-reader and same-time departure across the pulse-end round', async () => {
    const w = await stationWorld(), writer = w.writer(), reader = w.reader(); w.start();
    const a = w.mu(); w.subject.acceptMU(a); w.flush();
    const b = w.mu(27), due = writer.captureStationState().writtenDue!;
    const rounds: unknown[][] = [], edges: Array<[unknown, number]> = [];
    slotFeedbackSource(writer, 'Written')!.addFeedbackListener(() => edges.push([slotFeedbackValue(writer, 'Written'), rounds.length]));
    const off = w.runner.simEvents.registerEventParticipant('test.arrival-pulse', 30, {
      readSet: () => [], dueTime: () => null,
      settle: () => { rounds.push([slotFeedbackValue(writer, 'Written'), slotFeedbackValue(reader, 'ReadCount')]); return rounds.length < 2; },
    });
    w.at(due, () => {
      expect(w.subject.acceptMU(b)).toBe(true); w.subject.releaseMU(b);
      w.runner.simEvents.wake('test.arrival-pulse');
    }); w.flush(due); off();
    expect(edges).toEqual([[false, 0], [true, 1]]);
    expect(rounds).toEqual([[false, 1], [true, 2]]);
    expect(w.store.get(b.id, 'value')).toBe(9);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(2);
  });

  it('uses direct Value slots while a bound trigger supplies the ordered edge', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const writer = w.writer({ Source: 'Signal', TriggerOnEnter: false, Trigger: trigger });
    slotCommand(writer, 'ValueInt', 23); w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush(); expect(w.store.get(mu.id, 'value')).toBe(23);
  });

  it('wakes for a direct Trigger and reads the direct Value slot in that evaluation', async () => {
    const w = await stationWorld(), writer = w.writer({ Source: 'Signal', TriggerOnEnter: false });
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    slotCommand(writer, 'ValueInt', 31); slotCommand(writer, 'Trigger', true); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(31);
  });

  it('rebases a direct trigger replay without starting station work', async () => {
    const w = await stationWorld(), writer = w.writer({ TriggerOnEnter: false });
    const reader = w.reader({ TriggerOnEnter: false }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    for (const station of [writer, reader]) slotCommand(station, 'Trigger', true, { replay: true });
    w.runner.simEvents.wake('mu.data'); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(3); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    for (const station of [writer, reader]) slotCommand(station, 'Trigger', false);
    w.flush();
    for (const station of [writer, reader]) slotCommand(station, 'Trigger', true);
    w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(9); expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it('keeps product stations inactive and reports the unchanged warning without the test switch', async () => {
    const w = await stationWorld({ enabled: false }), writer = w.writer(), reader = w.reader();
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    slotCommand(writer, 'Trigger', true); slotCommand(reader, 'Trigger', true); w.flush(1);
    expect(w.plugin.handle.stationsActive).toBe(false);
    expect(w.store.get(mu.id, 'value')).toBe(3);
    expect(slotFeedbackValue(writer, 'Written')).toBe(false);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    expect(getProblems().filter(p => p.code === 'mu-data-des-stations-unsupported')).toHaveLength(1);
  });

  it('releases a running read and pulse on reset, deactivation and model clear', async () => {
    const w = await stationWorld(), writer = w.writer(), reader = w.reader({ ReadTime: .2 });
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    expect(slotFeedbackValue(reader, 'Busy')).toBe(true); expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    w.kernel.reset(); w.flush();
    expect(slotFeedbackValue(reader, 'Busy')).toBe(false); expect(slotFeedbackValue(writer, 'Written')).toBe(false);
    expect(w.store.size).toBe(0);
    w.plugin.onDeactivate(); expect(w.plugin.handle.stationsActive).toBe(false);
    expect(w.manager.streamEntries().some(stream => stream.id === 'mu.data')).toBe(false);
    w.viewer.emit('model-cleared'); expect(w.store.size).toBe(0);
  });
});


describe('DES station type and slot boundaries', () => {
  it.each([
    ['Int', 7, 'ValueInt', 23, 'Text'], ['Float', 1.5, 'ValueFloat', 2.75, 'Text'],
    ['Bool', false, 'ValueBool', true, 'Text'], ['Text', 'old', 'ValueText', 'new', 'Text'],
    ['Json', { old: 1 }, 'ValueText', '{"next":2}', 'Json'],
  ] as const)('selects the %s target slot even when competing slots are bound', async (kind, initial, field, input, TextAs) => {
    const w = await stationWorld();
    const bindings = { ValueInt: w.signal('int', 23, 'PLCOutputInt'), ValueFloat: w.signal('float', 2.75, 'PLCOutputFloat'),
      ValueBool: w.signal('bool', true, 'PLCOutputBool'), ValueText: w.signal('text', typeof input === 'string' ? input : 'unused', 'PLCOutputText') };
    // The declared legacy Float must stay Float, including an integer-valued signal on ValueInt.
    const writer = w.writer({ Field: 'target', Source: 'Signal', ...bindings, TextAs });
    w.start(); const mu = w.mu();
    if (kind !== 'Json') expect(w.store.initialize(mu.id, { Fields: [{ Name: 'target', Type: kind, Default: initial, ShowOnLabel: false }] })).toBe(true);
    else expect(w.store.set(mu.id, 'target', initial, 'station-test', mu.generation)).toBe(true);
    w.subject.acceptMU(mu); w.flush();
    expect(w.store.get(mu.id, writer.Field)).toEqual(kind === 'Json' ? { next: 2 } : input);
    expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    expect(writer.captureStationState().counter).toBe(1);
  });

  it.each([1, 2])('requires exactly one bound slot for an unknown target (%s bound)', async count => {
    const w = await stationWorld(), writer = w.writer({ Field: 'newField', Source: 'Signal',
      ValueInt: w.signal('int', 31, 'PLCOutputInt'), ValueBool: count === 2 ? w.signal('bool', true, 'PLCOutputBool') : null });
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    expect(w.store.get(mu.id, 'newField')).toBe(count === 1 ? 31 : undefined);
    expect(slotFeedbackValue(writer, 'Written')).toBe(count === 1);
    expect(writer.captureStationState().counter).toBe(1);
    expect(getProblems().filter(p => p.code === 'mu-data-writer-ambiguous')).toHaveLength(count === 2 ? 1 : 0);
  });

  it('truncates a Text signal to G8 and reports the truncation', async () => {
    const w = await stationWorld(), writer = w.writer({ Field: 'text', Source: 'Signal', ValueText: w.signal('text', 'x'.repeat(257), 'PLCOutputText') });
    w.start(); const mu = w.mu(); w.store.set(mu.id, 'text', '', 'station-test', mu.generation);
    w.subject.acceptMU(mu); w.flush();
    expect(w.store.get(mu.id, 'text')).toBe('x'.repeat(256));
    expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    expect(getProblems().filter(p => p.code === 'mu-data-text-truncated')).toHaveLength(1);
  });

  it('neutralizes a direct trigger during reading without cancelling or inventing a read', async () => {
    const w = await stationWorld(), reader = w.reader({ TriggerOnEnter: false, ReadTime: .2 });
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    slotCommand(reader, 'Trigger', true); w.flush();
    slotNeutralize(reader, 'Trigger'); w.flush();
    expect(reader.captureStationState()).toMatchObject({ phase: 'reading', due: .2, triggerLevel: false });
    w.flush(.2); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    slotCommand(reader, 'Trigger', true); w.flush(.2); w.flush(.4);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(2);
  });

  it('adds a decimal duration to event time without rounding to a tick', async () => {
    const w = await stationWorld(), reader = w.reader({ ReadTime: .2 }); w.start();
    const mu = w.mu(); w.at(.1, () => w.subject.acceptMU(mu)); w.flush(.1);
    expect(reader.captureStationState().due).toBe(.1 + .2);
    w.flush(.3); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    w.flush(.1 + .2); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it('rejects an RNG v1 run before a reader can accept work', async () => {
    const w = await stationWorld({ rngVersion: 1 }); w.reader();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      w.kernel.setMode('des');
      expect(error.mock.calls.flat().map(String).join(' ')).toContain('des-plugin-stream-rng-v1');
    } finally { error.mockRestore(); }
    expect(w.manager.streamEntries().some(stream => stream.id === 'mu.data')).toBe(false);
    expect(w.kernel.mode).not.toBe('des');
  });
});
