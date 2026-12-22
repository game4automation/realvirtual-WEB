// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { buildPlcIndex } from '../src/core/hmi/connect-plc-index';
import { describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { isSignalSourceSynchronized } from '../src/core/engine/rv-signal-sync';
import { fillAddressOps, planFillAddresses } from '../src/core/import/rv-fill-addresses';
import { legacyAdoptOps, matchPlcSignals, readMetadataAddress } from '../src/core/import/rv-plc-automap';
import { buildJsonTopicsFromRows, buildUdpSignalsFromSewRows, parseSewSymbolTable } from '../src/core/import/sew-symbol-table';
import type { ConnectInterface } from '../src/core/hmi/connect-store';

describe('P0 signal metadata', () => {
  it('Fill uses the exact key, even when Browse proposed a different name', () => {
    const plan = planFillAddresses({
      iface: { id: 'cell', type: 'S7', enabled: true, signals: [] } as ConnectInterface,
      model: ['Motor', 'Motor__Q0_0____Run'].map(name => ({ name, localName: name, type: 'PLCOutputBool' })),
      discovered: [{ displayName: 'Motor (Q0.0) — Run', symbolKey: 'Motor', protocolAddress: '%Q0.0',
        dataType: 'Bool', direction: 'output', browsePath: 'Motor', contract: 'current' }],
    });
    expect(plan.rows.map(r => [r.name, r.status])).toEqual([['Motor', 'create'], ['Motor__Q0_0____Run', 'not-found']]);
    expect(fillAddressOps(plan)).toEqual([expect.objectContaining({ name: 'Motor', protocolAddress: '%Q0.0',
      addressMode: 'fillEmpty' })]);
  });

  it('legacy adoption reads both Unity metadata shapes and ignores bare robot memory comments', () => {
    const model = [
      { name: 'Auto', comment: '%I0.2 · Automatic', metadataAddress: readMetadataAddress({ Address: '%I9.9' })! },
      { name: 'Grip', comment: 'M12.3' },
      { name: 'Axis', comment: 'DOut 20' },
      { name: 'Sensor', comment: 'Switch', metadataAddress: readMetadataAddress([
        { Key: 'TagName', Value: '%I1.1' }, { Key: 'Address', Value: '%I1.0' },
      ])! },
    ].map(s => ({ ...s, localName: s.name, type: 'PLCInputBool' }));
    expect(readMetadataAddress({ DeviceAddress: 'D100', Comment: 'Ready' })).toBe('D100');
    const report = matchPlcSignals(model, { signals: [], allowWebToPlc: true }, 'S7');
    expect(report.categories['no-address'].map(e => e.name)).toEqual(['Grip', 'Axis']);
    const ops = legacyAdoptOps('cell', report, []);
    expect(ops).toEqual([
      expect.objectContaining({ name: 'Auto', protocolAddress: '%I0.2', comment: 'Automatic' }),

      expect.objectContaining({ name: 'Sensor', protocolAddress: '%I1.0', comment: 'Switch' }),
    ]);
    const existing = [{ name: 'Auto', type: 'PLCInputBool', protocolAddress: '', comment: 'Commissioned', record: false }];
    expect(legacyAdoptOps('cell', report, existing)[0]).not.toHaveProperty('comment');
  });

  it('the same symbol table gives packed offsets per direction on UDP and addressless JSON keys', () => {
    const table = parseSewSymbolTable('Name;Type;Direction\nxStart;BOOL;PLC_OUT\nAck;BOOL;PLC_IN\nSpeed;REAL;PLC_OUT');
    expect(buildUdpSignalsFromSewRows(table).signals.map(s => [s.name, s.protocolAddress]))
      .toEqual([['xStart', '0:BOOL'], ['Ack', '0:BOOL'], ['Speed', '1:REAL']]);
    expect(buildJsonTopicsFromRows(table.rows).map(t => t.signals.map(s => [s.name, s.protocolAddress])))
      .toEqual([[['xStart', ''], ['Speed', '']], [['Ack', '']]]);
  });

  it('activity follows the concrete provider and synchronization also requires transport', () => {
    const store = new SignalStore();
    store.register('Auto', 'Cell/Auto', false, 'PLCInputBool');
    store.setSignalMeta('Auto', { comment: 'Automatic' });
    store.setPlcIndex(buildPlcIndex([{ id: 'plc-a', type: 'S7', enabled: true, signals: [
      { name: 'Auto', type: 'PLCInputBool', record: false, protocolAddress: '%I0.2', comment: '' },
    ] }]));
    expect(store.getSignalMeta('Auto')).toEqual({ source: 'S7', address: '%I0.2', comment: 'Automatic' });
    store.registerSignalProvider({ interfaceId: 'plc-a', signal: 'Auto' }, true);
    store.setInterfaceSynchronized('plc-b', false);
    expect(isSignalSourceSynchronized(store, 'Auto')).toBe(true);
    store.setInterfaceSynchronized('plc-a', false);
    expect(isSignalSourceSynchronized(store, 'Auto')).toBe(false);
    store.setInterfaceSynchronized('plc-a', true);
    store.setInterfaceSynchronized('S7', false);
    expect(isSignalSourceSynchronized(store, 'Auto')).toBe(true);
    store.setProviderTransport('websocket-realtime', ['plc-a', 'plc-b']);
    expect(isSignalSourceSynchronized(store, 'Auto')).toBe(false);
    store.setInterfaceSynchronized('websocket-realtime', true);
    expect(isSignalSourceSynchronized(store, 'Auto')).toBe(true);
    expect(store.isInterfaceSynchronized('plc-b')).toBe(false);
    expect(store.isInterfaceSynchronized('missing')).toBe(false);
    store.setConnectionProvider(() => true);
    store.setSignalProviderConnected({ interfaceId: 'plc-a' }, false);
    expect(store.getActivity('Auto', 10, 'live')).toBe('stale');
    store.setConnectionProvider(() => false);
    store.setSignalProviderConnected({ interfaceId: 'plc-a' }, true);
    store.createWriter('panel', 'hmi').set('Auto', true, 11);
    expect(store.getActivity('Auto', 12, 'live')).toBe('live');
  });
});
