// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2025 F11 / §9 `rv-fill-addresses` — "Fill addresses from controller", pure part.
 *
 * Binding rules under test (plan-589): exact name = symbolKey couples, the controller's
 * `protocolAddress` is what is written (an OPC UA NodeId, never the display path), a quoting/case
 * variant is only a suggestion, FillEmpty never overwrites, and the whole fill is ONE batch of
 * `signal.upsert{fillEmpty}`. Offered by capability: FANUC (no discovery) is not, FMI never.
 */

import { describe, expect, it } from 'vitest';
import {
  fillAddressOps,
  planFillAddresses,
  supportsFillAddresses,
} from '../src/core/import/rv-fill-addresses';
import { legacyAdoptOps, matchPlcSignals, type ModelPlcSignal } from '../src/core/import/rv-plc-automap';
import type { ConnectInterface, ConnectSignalSchema, DiscoveredSignal } from '../src/core/hmi/connect-store';

const model = (name: string, type = 'PLCOutputBool'): ModelPlcSignal => ({ name, localName: name, type });
const disc = (symbolKey: string, protocolAddress: string, direction: DiscoveredSignal['direction'] = 'output', dataType = ''): DiscoveredSignal => ({
  symbolKey, protocolAddress, displayName: symbolKey, dataType, direction, browsePath: symbolKey, contract: 'current',
});
const schema = (over: Partial<ConnectSignalSchema> = {}): ConnectSignalSchema => ({
  supportsDiscovery: true, supportsManualAdd: true, addressValidatable: false, directionFromAddress: false,
  addressLabel: 'Symbol', addressHint: '', addressExamples: [], dataTypes: [], ...over,
});
const iface = (over: Partial<ConnectInterface>): ConnectInterface =>
  ({ id: 'if1', type: 'TwinCat', enabled: true, signals: [], ...over } as ConnectInterface);

describe('planFillAddresses — TwinCAT', () => {
  it('couples exact names only, fills empty addresses, creates missing signals', () => {
    const plan = planFillAddresses({
      iface: iface({ signals: [{ name: 'MAIN.bStart', protocolAddress: '', type: 'PLCOutputBool', record: true }] }),
      model: [model('MAIN.bStart'), model('MAIN.rSpeed', 'PLCOutputFloat'), model('MAIN.bMissing')],
      discovered: [disc('MAIN.bStart', 'MAIN.bStart'), disc('MAIN.rSpeed', 'MAIN.rSpeed', 'output', 'LREAL'), disc('MAIN.bOther', 'MAIN.bOther')],
      schema: schema(),
    });
    expect(plan.rows.map(r => [r.name, r.status])).toEqual([
      ['MAIN.bStart', 'fill'], ['MAIN.rSpeed', 'create'], ['MAIN.bMissing', 'not-found'],
    ]);
    expect(plan.controllerOnly).toBe(1);
    const ops = fillAddressOps(plan);
    expect(ops).toEqual([
      { op: 'signal.upsert', interfaceId: 'if1', name: 'MAIN.bStart', protocolAddress: 'MAIN.bStart', addressMode: 'fillEmpty' },
      {
        op: 'signal.upsert', interfaceId: 'if1', name: 'MAIN.rSpeed', protocolAddress: 'MAIN.rSpeed', addressMode: 'fillEmpty',
        type: 'PLCOutputFloat', record: false, dataType: 'LREAL',
      },
    ]);
  });

  it('keeps a different existing address (FillEmpty) and reports an equal one as already set', () => {
    const plan = planFillAddresses({
      iface: iface({ signals: [
        { name: 'A', protocolAddress: 'GVL.A_old', type: 'PLCOutputBool', record: false },
        { name: 'B', protocolAddress: 'GVL.B', type: 'PLCOutputBool', record: false },
      ] }),
      model: [model('A'), model('B')],
      discovered: [disc('A', 'GVL.A'), disc('B', 'GVL.B')],
    });
    expect(plan.rows.map(r => r.status)).toEqual(['kept', 'already']);
    expect(plan.rows[0].existingAddress).toBe('GVL.A_old');
    expect(fillAddressOps(plan)).toEqual([]);
  });

  it('a quoting or case variant is only a suggestion — never written', () => {
    const plan = planFillAddresses({
      iface: iface({}),
      model: [model('DB1.Start'), model('main.speed', 'PLCOutputFloat')],
      discovered: [disc('"DB1".Start', '"DB1".Start'), disc('MAIN.Speed', 'MAIN.Speed')],
    });
    expect(plan.rows.map(r => [r.status, r.suggestion])).toEqual([
      ['name-variant', '"DB1".Start'], ['name-variant', 'MAIN.Speed'],
    ]);
    expect(fillAddressOps(plan)).toEqual([]);
  });

  it('refuses direction conflicts, duplicate symbols, names bound elsewhere and symbols without address', () => {
    const plan = planFillAddresses({
      iface: iface({}),
      model: [model('In', 'PLCInputBool'), model('Dup'), model('Other'), model('NoAddr')],
      discovered: [disc('In', 'GVL.In', 'output'), disc('Dup', 'X1'), disc('Dup', 'X2'), disc('Other', 'GVL.Other'), disc('NoAddr', '')],
      otherInterfaces: [iface({ id: 'if2', signals: [{ name: 'Other', protocolAddress: 'x', type: 'PLCOutputBool', record: false }] })],
    });
    expect(plan.rows.map(r => r.status)).toEqual(['direction-conflict', 'ambiguous', 'bound-elsewhere', 'no-address']);
    expect(fillAddressOps(plan)).toEqual([]);
  });

  it('writes into the topic container that holds the name, and refuses a name in two containers', () => {
    const plan = planFillAddresses({
      iface: iface({
        type: 'MQTT',
        signals: [{ name: 'Both', protocolAddress: '', type: 'PLCOutputBool', record: false }],
        topics: [
          { topic: 'plant/a', mode: 'ProcessImage', signals: [{ name: 'InTopic', protocolAddress: '', type: 'PLCOutputBool', record: false }] },
          { topic: 'plant/b', mode: 'ProcessImage', signals: [{ name: 'Both', protocolAddress: '', type: 'PLCOutputBool', record: false }] },
        ],
      }),
      model: [model('InTopic'), model('Both')],
      discovered: [disc('InTopic', '%I0.0'), disc('Both', '%I0.1')],
    });
    expect(plan.rows.map(r => [r.name, r.status, r.topic])).toEqual([
      ['InTopic', 'fill', 'plant/a'], ['Both', 'ambiguous', undefined],
    ]);
    expect(fillAddressOps(plan)[0]).toMatchObject({ topic: 'plant/a', name: 'InTopic' });
  });
});

describe('planFillAddresses — OPC UA', () => {
  it('writes the NodeId (protocolAddress), not the browse path, and only an allowed data type', () => {
    const plan = planFillAddresses({
      iface: iface({ type: 'OpcUa' }),
      model: [model('Line.Conveyor.Run'), model('Line.Conveyor.Speed', 'PLCOutputFloat')],
      discovered: [
        { ...disc('Line.Conveyor.Run', 'ns=2;s=Line.Conveyor.Run', 'output', 'Boolean'), browsePath: 'Objects/Line/Conveyor/Run' },
        { ...disc('Line.Conveyor.Speed', 'ns=2;i=4711', 'output', 'Double'), browsePath: 'Objects/Line/Conveyor/Speed' },
      ],
      schema: schema({ dataTypes: ['Bool', 'Float', 'Int'] }),
    });
    const ops = fillAddressOps(plan);
    expect(ops.map(o => o.protocolAddress)).toEqual(['ns=2;s=Line.Conveyor.Run', 'ns=2;i=4711']);
    // 'Boolean' / 'Double' are not in this schema's list → not sent (the gateway would refuse them).
    expect(ops.every(o => o.dataType === undefined)).toBe(true);
  });
});

describe('supportsFillAddresses', () => {
  it('follows supportsDiscovery and never offers FMI', () => {
    expect(supportsFillAddresses(schema({ supportsDiscovery: true }), false)).toBe(true);
    expect(supportsFillAddresses(schema({ supportsDiscovery: false }), false)).toBe(false); // FANUC
    expect(supportsFillAddresses(null, false)).toBe(false);
    expect(supportsFillAddresses(schema(), true)).toBe(false);
  });
});

describe('legacy adoption as fillEmpty ops (S7 / PLCSIM)', () => {
  it('S7: a bare address in a model comment leaves an empty binding untouched', () => {
    const existing = [{ name: 'Empty', protocolAddress: '', type: 'PLCOutputBool', record: true }];
    const report = matchPlcSignals([{ ...model('Empty'), comment: '%Q0.3' }], { signals: existing }, 'S7');
    expect(report.categories['no-address']).toEqual([{ name: 'Empty', type: 'PLCOutputBool', text: '%Q0.3' }]);
    expect(legacyAdoptOps('s7', report, existing)).toEqual([]);
  });

  it('S7: address · text creates and fills bindings while preserving existing addresses and PLC comments', () => {
    const models: ModelPlcSignal[] = [
      { name: 'Lamp', localName: 'Lamp', type: 'PLCOutputBool', comment: '%Q0.1 · Lamp green' },
      { name: 'Set', localName: 'Set', type: 'PLCOutputBool', comment: '%Q0.2 · Already set' },
      { name: 'Empty', localName: 'Empty', type: 'PLCOutputBool', comment: '%Q0.3 · Model text' },
    ];
    const existing = [
      { name: 'Set', protocolAddress: '%Q9.9', type: 'PLCOutputBool', record: true },
      { name: 'Empty', protocolAddress: '', type: 'PLCOutputBool', record: true, comment: 'PLC text' },
    ];
    const report = matchPlcSignals(models, { signals: existing }, 'S7');
    expect(legacyAdoptOps('s7', report, existing)).toEqual([
      {
        op: 'signal.upsert', interfaceId: 's7', name: 'Lamp', type: 'PLCOutputBool', protocolAddress: '%Q0.1',
        addressMode: 'fillEmpty', dataType: 'Bool', comment: 'Lamp green', record: false,
      },
      {
        op: 'signal.upsert', interfaceId: 's7', name: 'Empty', type: 'PLCOutputBool', protocolAddress: '%Q0.3',
        addressMode: 'fillEmpty', dataType: 'Bool',
      },
    ]);
  });

  it('PLCSIM: the PLC spelling of the tag is the address', () => {
    const report = matchPlcSignals(
      [{ name: 'FG01.bEnable', localName: 'FG01.bEnable', type: 'PLCOutputBool' }],
      { signals: [], discovered: [{ tag: '"FG01".bEnable', direction: 'output', dataType: 'Bool' }] },
      'PlcSimAdvanced',
    );
    expect(legacyAdoptOps('sim', report, [])).toEqual([{
      op: 'signal.upsert', interfaceId: 'sim', name: 'FG01.bEnable', type: 'PLCOutputBool',
      protocolAddress: '"FG01".bEnable', addressMode: 'fillEmpty', dataType: 'Bool', record: false,
    }]);
  });
});

describe('the model signal is binding for the coupling (Thomas 2026-11-05, supersedes plan-2025 P7 fix 7)', () => {
  it.each(['PLCOutputInt', 'PLCOutputBool', 'PLCOutputFloat'])('retypes configured %s to the text model type without changing the model', (type) => {
    const signals = [model('Recipe', 'PLCOutputText')];
    const before = structuredClone(signals);
    const plan = planFillAddresses({
      iface: iface({ signals: [{ name: 'Recipe', type, protocolAddress: '', record: false }] }),
      model: signals,
      discovered: [disc('Recipe', 'MAIN.Recipe', 'unknown', 'STRING(40)')],
    });
    expect(plan.rows[0]).toMatchObject({ status: 'retype', modelType: 'PLCOutputText' });
    expect(fillAddressOps(plan)).toEqual([{
      op: 'signal.upsert', interfaceId: 'if1', name: 'Recipe', protocolAddress: 'MAIN.Recipe',
      addressMode: 'fillEmpty', type: 'PLCOutputText',
    }]);
    expect(signals).toEqual(before);
  });

  it('an existing CONNECT signal of another direction is retyped to the model type, even with an empty address', () => {
    const plan = planFillAddresses({
      iface: iface({
        signals: [
          { name: 'MAIN.bStart', protocolAddress: '', type: 'PLCInputBool', record: false },
          { name: 'MAIN.bOk', protocolAddress: '', type: 'PLCOutputBool', record: false },
        ],
      }),
      model: [model('MAIN.bStart', 'PLCOutputBool'), model('MAIN.bOk', 'PLCOutputBool')],
      discovered: [disc('MAIN.bStart', 'MAIN.bStart', 'unknown'), disc('MAIN.bOk', 'MAIN.bOk', 'unknown')],
      schema: schema(),
    });
    expect(plan.rows.map(r => [r.name, r.status])).toEqual([['MAIN.bStart', 'retype'], ['MAIN.bOk', 'fill']]);
    expect(plan.rows[0].reason).toMatch(/Configured as PLCInputBool, retyped to the model type PLCOutputBool/);
    expect(fillAddressOps(plan)).toEqual([
      { op: 'signal.upsert', interfaceId: 'if1', name: 'MAIN.bStart', protocolAddress: 'MAIN.bStart', addressMode: 'fillEmpty', type: 'PLCOutputBool' },
      { op: 'signal.upsert', interfaceId: 'if1', name: 'MAIN.bOk', protocolAddress: 'MAIN.bOk', addressMode: 'fillEmpty' },
    ]);
  });

  it('a wrong value kind (an OPC UA Boolean once bound as Float) is retyped as well', () => {
    const plan = planFillAddresses({
      iface: iface({ type: 'OpcUa', signals: [{ name: 'din_start', protocolAddress: 'ns=4;s=GVL.din_start', type: 'PLCOutputFloat', record: false }] }),
      model: [model('din_start', 'PLCInputBool')],
      discovered: [disc('din_start', 'ns=4;s=GVL.din_start', 'unknown', 'Boolean')],
      schema: schema(),
    });
    expect(plan.rows[0]).toMatchObject({ status: 'retype' });
    expect(fillAddressOps(plan)[0]).toMatchObject({ type: 'PLCInputBool' });
  });

  it('also inside an MQTT topic', () => {
    const plan = planFillAddresses({
      iface: iface({
        type: 'MQTT', signals: [],
        topics: [{ topic: 't', mode: 'ProcessImage', signals: [{ name: 'X', protocolAddress: '', type: 'PLCOutputInt', record: false }] }],
      } as Partial<ConnectInterface>),
      model: [model('X', 'PLCInputInt')],
      discovered: [disc('X', '%IW2', 'unknown')],
      schema: schema(),
    });
    expect(plan.rows[0]).toMatchObject({ status: 'retype', topic: 't' });
    expect(fillAddressOps(plan)[0]).toMatchObject({ topic: 't', type: 'PLCInputInt' });
  });

  it('a direction the CONTROLLER states (read-only / write-only node) still blocks', () => {
    const plan = planFillAddresses({
      iface: iface({}),
      model: [model('In', 'PLCInputBool')],
      discovered: [disc('In', 'GVL.In', 'output')],
    });
    expect(plan.rows[0].status).toBe('direction-conflict');
    expect(fillAddressOps(plan)).toEqual([]);
  });
});

describe('plant internal Fill exclusion', () => {
  it('skips plant writers without claiming controller symbols or changing other rows/ops', () => {
    const input = { iface: iface({}), model: [model('Other')], discovered: [disc('Enable', 'MAIN.Enable'), disc('Other', 'MAIN.Other')] };
    const before = planFillAddresses(input);
    const after = planFillAddresses({ ...input, model: [{ ...model('Enable'), plantInternalWriter: 'Safety/Enable' }, ...input.model] });
    expect(after.rows[0].status).toBe('plant-internal');
    expect(after.rows[0].reason).toContain('Safety/Enable');
    expect(after.rows.slice(1)).toEqual(before.rows);
    expect(after.controllerOnly).toBe(before.controllerOnly);
    expect(fillAddressOps(after)).toEqual(fillAddressOps(before));
    const only = planFillAddresses({ ...input, model: [{ ...model('Enable'), plantInternalWriter: 'Safety/Enable' }] });
    expect(fillAddressOps(only)).toEqual([]);
  });
});
