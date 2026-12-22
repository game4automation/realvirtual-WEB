// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { createRobotIoMap, robotIoNumber, type RobotIoMapOptions } from '../src/core/robot-program/rv-robot-io-map';
import { newRobotMoveInstruction, newRobotProgram } from '../src/core/robot-program/rv-robot-program';
import { loadRobotPostProcessor } from '../src/core/robot-program/rv-robot-vendors';

function mapping(over: Partial<RobotIoMapOptions> = {}) {
  const result = createRobotIoMap({ interfaces: [{ id: 'ur', type: 'UniversalRobots', signals: [
    { name: 'Clamp99', protocolAddress: 'do0' }, { name: 'Ready88', protocolAddress: 'di7' },
  ] }], configuration: 'available', signalNameForAddress: a => a === '#clamp' ? 'Clamp99' : a === '#ready' ? 'Ready88' : undefined, ...over });
  if (!result.ok) throw new Error(result.refusal.message);
  return result.map;
}

describe('CONNECT robot IO boundary', () => {
  it.each([
    ['UniversalRobots', 'do0', 'output', 0], ['UniversalRobots', 'di7', 'input', 7],
    ['Kuka', 'out1', 'output', 1], ['Kuka', 'in32', 'input', 32],
    ['Fanuc', 'do2', 'output', 2], ['Fanuc', 'di3', 'input', 3],
  ] as const)('%s %s %s -> %i', (protocol, address, direction, n) => {
    expect(robotIoNumber(protocol, address, direction)).toBe(n);
  });

  it('rejects the wrong direction, wrong protocol grammar and Kuka zero', () => {
    expect(robotIoNumber('Kuka', 'out0', 'output')).toBeUndefined();
    expect(robotIoNumber('Kuka', 'do1', 'output')).toBeUndefined();
    expect(robotIoNumber('UniversalRobots', 'do1', 'input')).toBeUndefined();
    expect(robotIoNumber('Fanuc', 'DO[1]', 'output')).toBeUndefined();
    expect(robotIoNumber('Yaskawa', 'do1', 'output')).toBeUndefined();
  });

  it('defaults to the only robot interface and translates identity to CONNECT name', () => {
    const map = mapping();
    expect(map.interfaceId).toBe('ur');
    expect(map.protocol).toBe('UniversalRobots');
    expect(map.resolveOutput('Clamp99')).toBe(0);
    expect(map.resolveInput('Ready88')).toBe(7);
    expect(map.resolveSignal('#clamp', 'output')).toEqual({ Name: 'Clamp99', Number: 0, Resolved: true });
    expect(map.resolveSignal('#ready', 'input')).toEqual({ Name: 'Ready88', Number: 7, Resolved: true });
    expect(map.warnings).toEqual([]);
  });

  it('names multiple interfaces in the refusal and accepts the explicit interface id', () => {
    const interfaces = [{ id: 'one', type: 'UniversalRobots', signals: [] }, { id: 'two', type: 'Kuka', signals: [] },
      { id: 'plc', type: 'S7', signals: [] }];
    const result = createRobotIoMap({ interfaces, configuration: 'available', signalNameForAddress: () => undefined });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusal.code).toBe('interface');
      expect(result.refusal.message).toContain('one, two');
      expect(result.refusal.message).toContain('"I/O numbers from"');
      expect(result.refusal.message).toContain('"interface"');
    }
    expect(mapping({ interfaces, interface: 'two' }).interfaceId).toBe('two');
    const missing = createRobotIoMap({ interfaces, configuration: 'available', interface: 'missing', signalNameForAddress: () => undefined });
    expect(missing.ok).toBe(false);
  });

  it('automatically selects the single robot interface among unrelated PLC interfaces', () => {
    const map = mapping({ interfaces: [
      { id: 'codesys-nvl-1', type: 'Udp', signals: [{ name: 'Clamp99', protocolAddress: 'do99' }] },
      { id: 'ur', type: 'UniversalRobots', signals: [{ name: 'Clamp99', protocolAddress: 'do0' }] },
    ] });
    expect(map.interfaceId).toBe('ur');
    expect(map.resolveSignal('#clamp', 'output')).toEqual({ Name: 'Clamp99', Number: 0, Resolved: true });
    expect(map.warnings).toEqual([]);
  });

  it('explains why Automatic cannot use the sole UDP interface and keeps IO unresolved', () => {
    const map = mapping({ interfaces: [{ id: 'codesys-nvl-1', type: 'Udp',
      signals: [{ name: 'Clamp99', protocolAddress: 'do9' }] }] });
    expect(map.interfaceId).toBe('');
    expect(map.protocol).toBe('unknown');
    expect(map.warnings).toEqual([
      'Automatic CONNECT IO selection cannot use the configured interfaces (codesys-nvl-1 (Udp)): their protocols do not provide supported robot IO mappings; unresolved signals use placeholders.',
    ]);
    expect(map.resolveSignal('#clamp', 'output')).toEqual({ Name: 'UNMAPPED_DO_Clamp99', Resolved: false });
    map.resetWarnings?.();
    expect(map.warnings).toHaveLength(1);
    expect(map.warnings[0]).toContain('codesys-nvl-1 (Udp)');
  });

  it('distinguishes an empty configuration from configured non-robot protocols', () => {
    const map = mapping({ interfaces: [] });
    expect(map.warnings).toEqual(['CONNECT IO configuration contains no interfaces; unresolved signals use placeholders.']);
    expect(map.resolveSignal('#clamp', 'output').Number).toBeUndefined();
  });

  it('never accepts a signal name as an internal reference or guesses from address digits', () => {
    const map = mapping();
    expect(map.resolveSignal('Clamp99', 'output')).toMatchObject({ Resolved: false });
    expect(map.resolveSignal('#unknown42', 'output')).toMatchObject({ Name: 'UNMAPPED_DO__unknown42', Resolved: false });
    expect(map.resolveSignal('#unknown42', 'output').Number).toBeUndefined();
    const scoped = mapping({ signalNameForAddress: a => a === 'placement/tool#id' ? 'Clamp99' : undefined });
    expect(scoped.resolveSignal('placement/tool#id', 'output').Number).toBe(0);
    expect(scoped.resolveSignal('#id', 'output').Resolved).toBe(false);
  });

  it.each(['available', 'unreachable'] as const)('uses placeholders for %s incomplete configuration, without suffix guessing', configuration => {
    const map = mapping({ interfaces: [{ id: 'ur', type: 'UniversalRobots' }], configuration });
    const signal = map.resolveSignal('#clamp', 'output');
    expect(signal).toEqual({ Name: 'UNMAPPED_DO_Clamp99', Resolved: false });
    expect(map.warnings.join(' ')).toContain('placeholder');
  });

  it('permits only the legacy numeric placeholder when no configuration exists', () => {
    const map = mapping({ interfaces: [], configuration: 'absent' });
    expect(map.resolveSignal('#clamp', 'output')).toEqual({ Name: 'UNMAPPED_DO_Clamp99', Number: 99, Resolved: false });
    expect(map.warnings.join(' ')).toContain('absent');
  });

  it('leaves unknown robot protocols unresolved and refuses ambiguous duplicate mappings', () => {
    const map = mapping({ interfaces: [{ id: 'other', type: 'Yaskawa', signals: [{ name: 'Clamp99', protocolAddress: 'do9' }] }] });
    expect(map.protocol).toBe('unknown');
    expect(map.resolveSignal('#clamp', 'output').Number).toBeUndefined();
    const duplicate = mapping({ interfaces: [{ id: 'ur', type: 'UniversalRobots', signals: [
      { name: 'Clamp99', protocolAddress: 'do1' }, { name: 'Clamp99', protocolAddress: 'do2' },
    ] }] });
    expect(duplicate.resolveSignal('#clamp', 'output').Resolved).toBe(false);
  });

  it('translates attached addresses when formatting and reports unmapped signals', async () => {
    const p = newRobotProgram(); const m = newRobotMoveInstruction(); m.AnglesSource = 'solved';
    m.SetSignalName = '#clamp'; m.WaitSignalName = '#ready'; p.Instructions = [m];
    const before = JSON.stringify(p.Instructions);
    const pp = await loadRobotPostProcessor('abb-rapid', { ioMap: mapping() });
    const result = pp.emit(p);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files[0].content).toContain('SetDO Clamp99, 1;');
      expect(result.files[0].content).toContain('WaitDI Ready88, 1;');
    }
    expect(JSON.stringify(p.Instructions)).toBe(before);
    m.SetSignalName = '#missing';
    const unresolved = pp.emit(p);
    expect(unresolved.ok).toBe(true);
    if (unresolved.ok) expect(unresolved.files[0].content).toContain('SetDO UNMAPPED_DO__missing');
    expect(unresolved.warnings.join(' ')).toContain('#missing');
    m.SetSignalName = '#clamp';
    expect(pp.emit(p).warnings.join(' ')).not.toContain('#missing');
  });
});
