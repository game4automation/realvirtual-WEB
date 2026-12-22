// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { stationWorld } from './mu-data-des-station-fixture';
import { getProblems } from '../../src/core/hmi/problems-store';
import { slotFeedbackValue } from '../../src/core/engine/rv-slot-io';

describe('DES station Sensor reference: no fallback for an authored reference', () => {
  it('binds an empty Sensor to the station node without requiring a continuous Sensor', async () => {
    const w = await stationWorld(), writer = w.writer(), reader = w.reader(); w.start();
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(9); expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    expect(getProblems().filter(p => ['mu-data-no-sensor', 'mu-data-des-no-component'].includes(p.code))).toEqual([]);
  });

  it('binds to the referenced sensor component, never the station on its own node', async () => {
    const w = await stationWorld(), sensor = w.sensor(w.other);
    const writer = w.writer({ Sensor: sensor }), reader = w.reader({ Sensor: sensor }); w.start();
    const a = w.mu(1), b = w.mu(2); w.subject.acceptMU(a); w.second.acceptMU(b); w.flush();
    expect(w.store.get(a.id, 'value')).toBe(1); expect(w.store.get(b.id, 'value')).toBe(9);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9); expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it.each(['missing', 'ambiguous', 'pending'])('keeps an authored %s sensor unbound until resolution and reapply', async reason => {
    const w = await stationWorld(); w.sensor(w.node);
    // The component resolver preserves the authored record and leaves Sensor=null for all three verdicts.
    const raw = { unresolvedPath: 'Cell/RemoteSensor', reason };
    w.node.userData.realvirtual.MUDataWriter = { Sensor: raw };
    w.node.userData.realvirtual.BarcodeReader = { Sensor: raw };
    const writer = w.writer(), reader = w.reader(); w.start();
    const a = w.mu(7); w.subject.acceptMU(a); w.flush();
    expect(w.store.get(a.id, 'value')).toBe(7); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    expect(getProblems().filter(p => p.code === 'mu-data-no-sensor')).toHaveLength(2);
    expect(getProblems().filter(p => p.code === 'mu-data-des-no-component')).toEqual([]);
    const resolved = w.sensor(w.other); writer.Sensor = resolved; reader.Sensor = resolved;
    writer.reapplyConfig(); reader.reapplyConfig();
    const b = w.mu(8); w.second.acceptMU(b); w.flush();
    expect(w.store.get(a.id, 'value')).toBe(7); expect(w.store.get(b.id, 'value')).toBe(9);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(getProblems().filter(p => p.code === 'mu-data-no-sensor')).toEqual([]);
    expect(w.node.userData.realvirtual.MUDataWriter.Sensor).toBe(raw);
  });

  it.each(['unattached', 'none'] as const)('reports mu-data-des-no-component at %s and clears it after a valid rebind', async target => {
    const w = await stationWorld(), invalid = w.sensor(w[target]);
    const writer = w.writer({ Sensor: invalid }), reader = w.reader({ Sensor: invalid }); w.start();
    const a = w.mu(13); w.subject.acceptMU(a); w.flush();
    expect(w.store.get(a.id, 'value')).toBe(13); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    const problems = getProblems().filter(p => p.code === 'mu-data-des-no-component');
    expect(problems).toHaveLength(2);
    expect(problems.every(p => p.severity === 'warning' && p.nodePath && p.componentType)).toBe(true);
    expect(getProblems().filter(p => p.code === 'mu-data-no-sensor')).toEqual([]);
    writer.Sensor = null; reader.Sensor = null; writer.reapplyConfig(); reader.reapplyConfig();
    expect(getProblems().filter(p => p.code === 'mu-data-des-no-component')).toEqual([]);
    const b = w.mu(14); w.subject.acceptMU(b); w.flush();
    expect(w.store.get(b.id, 'value')).toBe(9); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
  });

  it('reports a missing DES component on the own node and releases its finding with the feature', async () => {
    const w = await stationWorld(); w.writer({}, w.unattached); w.reader({}, w.unattached); w.start();
    expect(getProblems().filter(p => p.code === 'mu-data-des-no-component')).toHaveLength(2);
    w.plugin.onDeactivate(); expect(getProblems().filter(p => p.code === 'mu-data-des-no-component')).toEqual([]);
  });

  it('refreshes the participant readSet after rebinding Trigger and ValueInt', async () => {
    const w = await stationWorld();
    const oldTrigger = w.signal('oldTrigger', false, 'PLCOutputBool'), oldValue = w.signal('oldValue', 1, 'PLCOutputInt');
    const trigger = w.signal('newTrigger', false, 'PLCOutputBool'), value = w.signal('newValue', 2, 'PLCOutputInt');
    const writer = w.writer({ Source: 'Signal', TriggerOnEnter: false, Trigger: oldTrigger, ValueInt: oldValue }); w.start();
    const mu = w.mu(0); w.subject.acceptMU(mu); w.flush();
    writer.Trigger = trigger; writer.ValueInt = value; writer.reapplyConfig();
    w.signalStore.setMany({ oldTrigger: true, oldValue: 99 }, 0); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(0);
    w.signalStore.setMany({ newTrigger: true, newValue: 42 }, 0); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(42);
  });

  it('rejects a facade without arrivalComponentKeyFor and releases the failed preparation', async () => {
    const w = await stationWorld(), writer = w.writer(), reader = w.reader();
    const events = w.runner.simEvents, lookup = events.arrivalComponentKeyFor;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      events.arrivalComponentKeyFor = undefined;
      w.kernel.setMode('des');
      expect(w.kernel.mode).toBe('continuous');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('setMode("des")'),
        expect.objectContaining({ message: 'MU data stations require DES event capabilities' }));
      expect(w.manager.streamEntries().some(stream => stream.id === 'mu.data')).toBe(false);
      expect(slotFeedbackValue(writer, 'Written')).toBe(false);
      expect(slotFeedbackValue(reader, 'Busy')).toBe(false);
    } finally { events.arrivalComponentKeyFor = lookup; error.mockRestore(); }
    w.start(); const mu = w.mu(); w.subject.acceptMU(mu); w.flush();
    expect(w.store.get(mu.id, 'value')).toBe(9); expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
  });
});
