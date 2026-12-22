// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { stationWorld } from './mu-data-des-station-fixture';
import { MUDataDESStations } from '../../src/features/mu-data-des-stations';
import { slotFeedbackSource, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { setRemoteOwnershipActive } from '../../src/core/engine/rv-slot-authority';

describe('P1a review: pulse barrier and material history', () => {
  it('ends pulses globally before an MU passes from a writer to a reader on another component', async () => {
    const w = await stationWorld(), writer = w.writer({ Source: 'Counter', CounterStart: 4 });
    const reader = w.reader({}, w.other); w.start();
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const a = w.mu(); w.subject.acceptMU(a); w.flush();
    const x = w.mu(27), due = writer.stationDue!, rounds: unknown[][] = [], edges: Array<[unknown, number]> = [];
    slotFeedbackSource(writer, 'Written')!.addFeedbackListener(() => edges.push([slotFeedbackValue(writer, 'Written'), rounds.length]));
    const off = w.runner.simEvents.registerEventParticipant('test.global-pulse', 30, {
      readSet: () => [], dueTime: () => null,
      settle: () => { rounds.push([slotFeedbackValue(writer, 'Written'), slotFeedbackValue(reader, 'ReadCount')]); return rounds.length < 2; },
    });
    w.at(due, () => {
      expect(w.subject.acceptMU(x)).toBe(true); w.subject.transferMU(x);
      w.runner.simEvents.wake('test.global-pulse');
    }); w.flush(due); off();
    expect(edges).toEqual([[false, 0], [true, 1]]);
    expect(rounds).toEqual([[false, 0], [true, 1]]);
    expect(w.store.get(x.id, 'value')).toBe(5); expect(slotFeedbackValue(reader, 'DataInt')).toBe(5);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
  });

  it('retains every applied batch and its values across a pulse-only round', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const value = w.signal('value', 0, 'PLCOutputInt'), written = w.signal('written', false, 'PLCInputBool');
    const writer = w.writer({ Source: 'Signal', ValueInt: value, Trigger: trigger, Written: written, TriggerOnEnter: false }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    w.signalStore.setMany({ trigger: true, value: 1 }, 0); w.flush();
    w.signalStore.set('trigger', false, 0); w.flush();
    const b = w.mu(0), writes: unknown[] = [];
    let moved = false, accepted = false;
    const offSignal = w.signalStore.subscribe('written', level => {
      if (level === true && !moved) {
        moved = true; w.subject.releaseMU(mu); accepted = w.subject.acceptMU(b);
      }
    });
    const off = w.store.onChange((_id, _field, v) => writes.push(v));
    const due = writer.stationDue!;
    w.at(due, () => {
      w.signalStore.setMany({ trigger: true, value: 2 }, 0);
      w.signalStore.set('trigger', false, 0);
      w.signalStore.setMany({ trigger: true, value: 3 }, 0);
    }); w.flush(due); off(); offSignal();
    expect(moved).toBe(true); expect(accepted).toBe(true);
    expect(writes).toEqual([2, 3]); expect(w.store.get(mu.id, 'value')).toBe(3);
    expect(w.store.get(b.id, 'value')).toBe(0);
  });

  it('rebinding a value slot between pulse and evaluation preserves the held trigger exactly once', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const oldValue = w.signal('oldValue', 1, 'PLCOutputInt'), newValue = w.signal('newValue', 7, 'PLCOutputInt');
    const writer = w.writer({ Source: 'Signal', ValueInt: oldValue, Trigger: trigger, TriggerOnEnter: false }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush(); w.signalStore.set('trigger', false, 0); w.flush();
    const due = writer.stationDue!, writes: unknown[] = [];
    const offWrites = w.store.onChange((_id, _field, v) => writes.push(v));
    let rebound = false;
    const off = w.runner.simEvents.registerEventParticipant('test.rebind-held', 30, {
      readSet: () => [], dueTime: () => null,
      settle: () => {
        if (!rebound) { rebound = true; writer.ValueInt = newValue; writer.reapplyConfig(); }
        return false;
      },
    });
    w.at(due, () => { w.signalStore.set('trigger', true, 0); w.runner.simEvents.wake('test.rebind-held'); });
    w.flush(due); off(); offWrites();
    expect(rebound).toBe(true); expect(writes).toEqual([7]); expect(w.store.get(mu.id, 'value')).toBe(7);
  });

  it('reset between pulse and evaluation discards the held batch and old material without replaying either', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const value = w.signal('value', 1, 'PLCOutputInt');
    const writer = w.writer({ Source: 'Signal', ValueInt: value, Trigger: trigger, TriggerOnEnter: false });
    const reader = w.reader({}, w.other); let armed = false, resets = 0;
    w.registerPreparation('test.reset-held', { prepare(run) {
      run.events.registerEventParticipant('test.reset-held', 30, {
        readSet: () => [], dueTime: () => null,
        settle: () => {
          if (armed) {
            armed = false; resets++;
            expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
            w.kernel.reset();
          }
          return false;
        },
      });
    } });
    w.start(); w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush(); w.signalStore.set('trigger', false, 0); w.flush();
    const due = writer.stationDue!, x = w.mu(27), writes: unknown[] = [];
    const off = w.store.onChange((_id, _field, v) => writes.push(v));
    w.at(due, () => {
      w.subject.acceptMU(x); w.subject.transferMU(x);
      w.signalStore.setMany({ trigger: true, value: 2 }, 0);
      armed = true; w.runner.simEvents.wake('test.reset-held');
    });
    w.kernel.tick(due);
    expect(resets).toBe(1); expect(w.store.size).toBe(0); expect(writes).toEqual([]);
    w.flush(); const fresh = w.mu(0); w.subject.acceptMU(fresh); w.flush();
    w.signalStore.set('trigger', false, 0); w.flush();
    w.signalStore.setMany({ trigger: true, value: 3 }, 0); w.flush(); off();
    expect(writes).toEqual([3]); expect(w.store.get(fresh.id, 'value')).toBe(3);
  });

  it('places synchronous material after the current applied batch and every already queued batch', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const value = w.signal('value', 0, 'PLCOutputInt'), written = w.signal('written', false, 'PLCInputBool');
    w.writer({ Source: 'Signal', ValueInt: value, Trigger: trigger, Written: written, TriggerOnEnter: false }); w.start();
    const a = w.mu(0), b = w.mu(0); w.subject.acceptMU(a); w.flush();
    let moved = false, accepted = false;
    let queuedAtArrival: number | null = null;
    const offSignal = w.signalStore.subscribe('written', level => {
      if (level === true && !moved) {
        moved = true; queuedAtArrival = w.runner.simEvents.queuedBatches!('mu.data');
        w.subject.releaseMU(a); accepted = w.subject.acceptMU(b);
      }
    });
    const writes: Array<[number, unknown]> = [], offWrites = w.store.onChange((id, _field, v) => writes.push([id, v]));
    w.signalStore.setMany({ trigger: true, value: 1 }, 0);
    w.signalStore.set('trigger', false, 0); w.signalStore.setMany({ trigger: true, value: 2 }, 0);
    w.flush(); offSignal(); offWrites();
    expect(moved).toBe(true); expect(accepted).toBe(true); expect(queuedAtArrival).toBe(2);
    expect(writes).toEqual([[a.id, 1], [a.id, 2]]);
    expect(w.store.get(b.id, 'value')).toBe(0);
  });
});

describe('P1a review: authority, bindings and cold paths', () => {
  it('discards an inactive read silently so its expired deadline cannot hide another station', async () => {
    const w = await stationWorld(), a = w.reader({ ReadTime: .1 }), b = w.reader({ ReadTime: .2 }, w.other); w.start();
    const x = w.mu(11), y = w.mu(22); w.subject.acceptMU(x); w.second.acceptMU(y); w.flush();
    const outputs = a.captureStationState().outputs, updates: unknown[] = [];
    for (const field of ['Busy', 'ReadOK', 'NoRead', 'ReadCount']) {
      slotFeedbackSource(a, field)!.addFeedbackListener(() => updates.push(field));
    }
    a.isOwner = false; w.flush(.1);
    expect(a.captureStationState().phase).toBe('idle'); expect(a.stationDue).toBeNull();
    expect(a.captureStationState().outputs).toEqual(outputs); expect(updates).toEqual([]);
    w.flush(.2); expect(slotFeedbackValue(b, 'ReadOK')).toBe(true); expect(slotFeedbackValue(b, 'DataInt')).toBe(22);
    expect(slotFeedbackValue(b, 'ReadCount')).toBe(1);
  });

  it.each(['due', 'departure'] as const)('runtime inactivity discards a read without publishing on %s', async path => {
    const w = await stationWorld(), reader = w.reader({ ReadTime: .2 }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    const target = reader.captureStationState().target!, outputs = reader.captureStationState().outputs;
    const feedback = vi.fn(); slotFeedbackSource(reader, 'ReadOK')!.addFeedbackListener(feedback);
    setRemoteOwnershipActive(true);
    if (path === 'due') reader.hostDue(.2); else reader.hostDeparted(target, .2);
    expect(reader.stationDue).toBeNull(); expect(reader.captureStationState().phase).toBe('idle');
    expect(reader.captureStationState().outputs).toEqual(outputs); expect(feedback).not.toHaveBeenCalled();
    setRemoteOwnershipActive(false); w.flush(.2); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
  });

  it('plans a future deadline even if another active station retained an expired one', async () => {
    const w = await stationWorld(), a = w.reader({ ReadTime: .1 }), b = w.reader({ ReadTime: .2 }, w.other); w.start();
    w.subject.acceptMU(w.mu(11)); w.second.acceptMU(w.mu(22)); w.flush();
    // Fault injection: retain one expired deadline without changing the second reader's timer.
    const due = vi.spyOn(a, 'hostDue').mockImplementation(() => {});
    try { w.flush(.1); expect(a.stationDue).toBe(.1); }
    finally { due.mockRestore(); }
    w.flush(.2); expect(slotFeedbackValue(b, 'ReadOK')).toBe(true); expect(slotFeedbackValue(b, 'DataInt')).toBe(22);
  });

  it('retains obsolete read names until queued batches drain, keeping material boundaries unchanged', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const value = w.signal('value', 0, 'PLCOutputInt'), obsolete = w.signal('obsolete', 0, 'PLCOutputInt');
    w.writer({ Source: 'Signal', ValueInt: value, Trigger: trigger, TriggerOnEnter: false });
    const other = w.writer({ Source: 'Signal', ValueInt: obsolete, TriggerOnEnter: false }, w.other); w.start();
    const a = w.mu(0), b = w.mu(0); w.subject.acceptMU(a); w.flush();
    const refresh = vi.spyOn(w.runner.simEvents, 'refreshEventParticipant');
    try {
      w.signalStore.set('obsolete', 1, 0);
      w.subject.releaseMU(a); w.subject.acceptMU(b);
      w.signalStore.setMany({ trigger: true, value: 7 }, 0);
      other.ValueInt = null; other.reapplyConfig();
      expect(refresh).not.toHaveBeenCalled(); expect(w.runner.simEvents.queuedBatches!('mu.data')).toBe(2);
      w.flush();
      expect(w.store.get(a.id, 'value')).toBe(0); expect(w.store.get(b.id, 'value')).toBe(7);
      expect(refresh).toHaveBeenCalledTimes(1);
      w.signalStore.set('obsolete', 2, 0); expect(w.runner.simEvents.queuedBatches!('mu.data')).toBe(0);
    } finally { refresh.mockRestore(); }
  });

  it('does not refresh or lose a queued edge when non-binding configuration is reapplied', async () => {
    const w = await stationWorld(), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const writer = w.writer({ Trigger: trigger, TriggerOnEnter: false }); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    const refresh = vi.spyOn(w.runner.simEvents, 'refreshEventParticipant');
    try {
      w.signalStore.set('trigger', true, 0); writer.reapplyConfig(); writer.reapplyConfig();
      expect(refresh).not.toHaveBeenCalled(); w.flush(); expect(w.store.get(mu.id, 'value')).toBe(9);
    } finally { refresh.mockRestore(); }
  });

  it('does not expose stationsPrepared while station preparation is still able to fail', async () => {
    const w = await stationWorld(), writer = w.writer();
    const observed: boolean[] = [];
    const config = vi.spyOn(writer, 'reapplyConfig').mockImplementation(() => {
      observed.push(Reflect.get(w.plugin, 'des').stationsPrepared); throw new Error('station prepare failed');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      w.kernel.setMode('des'); expect(w.kernel.mode).toBe('continuous');
      expect(observed).toEqual([false]); expect(Reflect.get(w.plugin, 'des').stationsPrepared).toBe(false);
    } finally { config.mockRestore(); error.mockRestore(); }
    w.start(); expect(Reflect.get(w.plugin, 'des').stationsPrepared).toBe(true);
  });

  it('does not capture station snapshots while evaluating or planning deadlines', async () => {
    const w = await stationWorld(), writer = w.writer(), reader = w.reader({ ReadTime: .2 });
    const captureWriter = vi.spyOn(writer, 'captureStationState'), captureReader = vi.spyOn(reader, 'captureStationState');
    try {
      w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush(.2);
      expect(captureWriter).not.toHaveBeenCalled(); expect(captureReader).not.toHaveBeenCalled();
      expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
    } finally { captureWriter.mockRestore(); captureReader.mockRestore(); }
  });

  it('does not request an extra round for an empty rebind', async () => {
    const w = await stationWorld(), writer = w.writer(), sensor = w.sensor(w.other); w.start();
    const settle = vi.spyOn(MUDataDESStations.prototype, 'settle');
    try {
      writer.Sensor = sensor; writer.reapplyConfig(); w.flush();
      expect(settle).toHaveBeenCalledTimes(1); expect(settle.mock.results[0]).toMatchObject({ type: 'return', value: false });
    } finally { settle.mockRestore(); }
  });
});
