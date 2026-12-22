// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { browseOptions, compareBrowse } from '../src/core/hmi/signal-browse-status';
import type { ConnectInterface, DiscoveredSignal } from '../src/core/hmi/connect-types';
import { FILL_ROW_STATUSES } from '../src/core/import/rv-fill-addresses';

it('groups all twelve planner results and keeps the configured address separate', () => {
  const model = { name: 'Motor', localName: 'Motor', type: 'PLCOutputBool' };
  const entry = { ...model, protocolAddress: 'Q0.0', record: false };
  const iface: ConnectInterface = { id: 'cell', type: 'S7', enabled: true, signals: [] };
  const hit: DiscoveredSignal = { displayName: 'Motor', symbolKey: 'Motor', dataType: 'Bool',
    direction: 'output', protocolAddress: 'Q0.0', browsePath: 'Motor' };
  function outcome(signals: ConnectInterface['signals'], discovered = [hit], internal = false, elsewhere = false) {
    const [result] = compareBrowse([{ ...iface, signals }, ...(elsewhere ? [{ ...iface, id: 'other', signals: [entry] }] : [])],
      { target: { epoch: 1, baseUrl: '', documentContext: 1 }, profile: null, rows: new Map([['cell', discovered]]) },
      internal ? { ...model, plantInternalWriter: 'Plant' } : model);
    return [result.row.status, result.group];
  }
  const cases = [
    outcome([], [hit], true), outcome([{ ...entry, protocolAddress: '' }]), outcome([]),
    outcome([{ ...entry, type: 'PLCOutputFloat' }]), outcome([entry]),
    outcome([{ ...entry, protocolAddress: 'Q1.0' }]), outcome([], [{ ...hit, symbolKey: 'MOTOR' }]),
    outcome([], []), outcome([], [{ ...hit, protocolAddress: '' }]), outcome([], [{ ...hit, direction: 'input' }]),
    outcome([], [hit, hit]), outcome([], [hit], false, true),
  ];
  expect(cases.map(([status]) => status)).toEqual(FILL_ROW_STATUSES);
  expect(cases.map(([, group]) => group)).toEqual([
    'Conflict', 'Bindable', 'Bindable', 'Bindable', 'Bound', 'Conflict', 'Spelling variant', 'No match',
    'Conflict', 'Conflict', 'Ambiguous', 'Conflict',
  ]);
  expect(outcome([entry, { ...entry, protocolAddress: 'Q1.0' }])).toEqual(['ambiguous', 'Ambiguous']);
  expect(entry.protocolAddress).toBe('Q0.0');
});

it('offers only exact browse keys for the current interfaces', () => {
  const row: DiscoveredSignal = { displayName: 'Speed', symbolKey: '2:Line/2:"Speed, rpm"',
    dataType: 'Double', direction: 'unknown', protocolAddress: 'ns=2;i=5', browsePath: 'Line/Speed' };
  const options = browseOptions([{ id: 'opc', type: 'OpcUa', enabled: true, signals: [] }], {
    target: { epoch: 1, baseUrl: '', documentContext: 1 }, profile: null,
    rows: new Map([['opc', [row, { ...row, symbolKey: '', suggestedName: '' }]], ['old', [{ ...row, symbolKey: 'Gone' }]]]),
  });
  expect([...options.keys()]).toEqual(['2:Line/2:"Speed, rpm"']);
});
