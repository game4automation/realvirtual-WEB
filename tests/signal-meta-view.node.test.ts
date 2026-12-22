// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { labelOf, unitOf, type PlcMeta } from '../src/core/engine/rv-signal-meta-view';
import { signalSourceKey } from '../src/core/engine/rv-signal-provider';
import { buildPlcIndex, ConnectPlcProjection } from '../src/core/hmi/connect-plc-index';
import type { ConnectInterface, ConnectSnapshot } from '../src/core/hmi/connect-types';

const signal = 'DB.Run';
const ref = { interfaceId: 'one', signal };
const plc: PlcMeta = { ...ref, signalSourceKey: signalSourceKey(ref), enabled: true, source: 'S7', comment: 'Controller' };
const unitDef = { dims: { m: 1 }, factor: 1, offset: 0 };
function iface(id: string, comment?: string, enabled = true): ConnectInterface {
  return { id, type: 'S7', enabled, signals: [
    { name: signal, type: 'PLCOutputBool', record: false, protocolAddress: id, comment },
  ] };
}

describe('F8 labels and units', () => {
  for (let mask = 0; mask < 16; ++mask) {
    it('selects model, PLC, FMU, node, symbol in order, combination ' + mask, () => {
      const expected = mask & 1 ? 'Model' : mask & 2 ? 'Controller' : mask & 4 ? 'Source' : mask & 8 ? 'Node' : signal;
      expect(labelOf(signal, mask & 8 ? 'Node' : '  ', { comment: mask & 1 ? 'Model' : '' },
        mask & 2 ? plc : { ...plc, comment: ' ' }, { description: mask & 4 ? 'Source' : undefined })).toBe(expected);
    });
  }
  for (const model of [undefined, 'mm']) for (const source of [undefined, 'm']) {
    it('display unit ' + model + ' / ' + source, () => {
      expect(unitOf({ unit: model }, { unit: source })).toBe(model ?? source);
    });
  }
});

describe('F9 metadata field ownership', () => {
  it('keeps absent fields absent even for a known signal, with a separate guaranteed label', () => {
    const store = new SignalStore();
    expect(store.getSignalMeta(signal)).toBeUndefined();
    store.register(signal, 'Root/Motor', false, 'PLCOutputBool');
    store.setModelMeta(signal, { symbol: signal, comment: ' ', unit: 'mm', format: '0.0' });
    expect(store.getSignalMeta(signal)).toBeUndefined();
    expect(store.labelOf(signal)).toBe('Motor');
    expect(store.unitOf(signal)).toBe('mm');
    store.setPlcIndex(buildPlcIndex([iface('one', '')]));
    expect(store.getSignalMeta(signal)).toStrictEqual({ address: 'one', source: 'S7' });
    expect(store.labelOf(signal)).toBe('Motor');
  });

  it.each([true, false])('combines all owners regardless of registration order, PLC first %s', first => {
    const store = new SignalStore();
    const index = buildPlcIndex([iface('one', 'Controller')]);
    if (first) store.setPlcIndex(index);
    store.setSourceMeta(signal, { source: 'FMU · Pump', description: 'Stroke', unit: 'm', unitDef });
    store.setModelMeta(signal, { symbol: signal, comment: 'Model', unit: 'mm', format: '0.00', originDataType: 'REAL' });
    store.setSignalMeta(signal, { originDataType: 'LREAL', Generated: true });
    if (!first) store.setPlcIndex(index);
    expect(store.getSignalMeta(signal)).toStrictEqual({
      source: 'S7', address: 'one', comment: 'Model', unit: 'm', unitDef, originDataType: 'LREAL', Generated: true,
    });
    expect(store.getSignalMeta(signal)?.unitDef).toBe(unitDef);
    expect(store.unitOf(signal)).toBe('mm');
    expect(store.labelOf(signal)).toBe('Model');
    store.clearSignalMetaField(signal, 'comment');
    expect(store.getSignalMeta(signal)?.comment).toBe('Controller');
    expect(store.labelOf(signal)).toBe('Controller');
    store.setSignalMeta(signal, { originDataType: 'REAL' });
    store.setPlcIndex(undefined);
    expect(store.getSignalMeta(signal)).toStrictEqual({
      source: 'FMU · Pump', unit: 'm', unitDef, originDataType: 'REAL', Generated: true,
    });
    expect(store.labelOf(signal)).toBe('Stroke');
    expect(store.sourceMeta(signal)?.description).toBe('Stroke');
    expect(store.plcMeta(signal)).toBeUndefined();
  });

  it('replaces an address with an addressless row without modifying local data', () => {
    const store = new SignalStore();
    const row = iface('one', 'old');
    store.setPlcIndex(buildPlcIndex([row]));
    const next = iface('one');
    next.signals![0].protocolAddress = '';
    store.setPlcIndex(buildPlcIndex([next]));
    expect(store.getSignalMeta(signal)).toStrictEqual({ source: 'S7' });
    expect(store.modelMeta(signal)).toBeUndefined();
    expect(store.sourceMeta(signal)).toBeUndefined();
  });
});

describe('F7 projection', () => {
  it('retains config order for ties, prefers enabled rows, and uses the selected provider for activity', () => {
    const store = new SignalStore();
    store.register(signal, 'Root/Motor', false, 'PLCOutputBool');
    const one = iface('one', 'First');
    const two = iface('two', 'Second');
    store.setPlcIndex(buildPlcIndex([one, two]));
    store.registerSignalProvider(ref, true);
    store.registerSignalProvider({ interfaceId: 'two', signal }, false);
    store.createWriter('panel', 'hmi').set(signal, true, 1);
    expect(store.plcSources(signal).map(row => row.interfaceId)).toEqual(['one', 'two']);
    expect(store.plcMeta(signal)?.interfaceId).toBe('two');
    expect(store.getActivity(signal, 2, 'live')).toBe('stale');
    store.setPlcIndex(buildPlcIndex([one, { ...two, enabled: false }]));
    expect(store.plcMeta(signal)?.interfaceId).toBe('one');
    expect(store.getActivity(signal, 2, 'live')).toBe('live');
    store.setPlcIndex(buildPlcIndex([{ ...one, enabled: false }]));
    expect(store.getSignalMeta(signal)?.comment).toBe('First');
    expect(store.getActivity(signal, 2, 'live')).toBe('stale');
  });

  it('memoizes the array, retains the last valid snapshot on loss, and accepts a confirmed empty list', () => {
    const projection = new ConnectPlcProjection();
    const snap = { state: 'connected', interfaces: [iface('one')] } as ConnectSnapshot;
    const index = projection.update(snap, 'a', true, true);
    expect(projection.update({ ...snap }, 'a', true, true)).toBe(index);
    const empty = { ...snap, interfaces: [] };
    expect(projection.update({ ...empty, state: 'disconnected' }, 'a', true, false)).toBe(index);
    expect(projection.update({ ...empty, gatewayUnreachable: true }, 'a', true, true)).toBe(index);
    expect(projection.update(empty, 'a', true, false)).toBe(index);
    expect(projection.update(empty, 'a', true, true)?.selected(signal)).toBeUndefined();
    projection.update(snap, 'a', true, true);
    expect(projection.update(snap, 'b', true, false)).toBeUndefined();
    projection.update(snap, 'b', true, true);
    expect(projection.update(snap, 'b', false, true)).toBeUndefined();
  });
});
