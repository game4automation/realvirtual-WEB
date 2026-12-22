// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { buildGvlExport, type GvlExportOptions } from '../src/core/import/codesys-gvl-export';
import { parseCodesysNvl } from '../src/core/import/codesys-nvl';
import type { ModelPlcSignal } from '../src/core/import/rv-plc-automap';

const options: GvlExportOptions = { interfaceName: 'Cell', floatType: 'REAL', listIdPlcToTwin: 1, listIdTwinToPlc: 2,
  intervalMs: 50, minGapMs: 20, senderAddress: '127.0.0.1', senderPort: 1203, receiverPort: 1202, exclude: [] };
const signal = (name: string, type = 'PLCOutputBool', comment?: string): ModelPlcSignal => ({ name, localName: name, type, comment });
const build = (signals: ModelPlcSignal[], patch: Partial<GvlExportOptions> = {}) => buildGvlExport(signals, { ...options, ...patch });

describe('CODESYS GVL export layout', () => {
  it('maps both PLC directions and mixed unaligned types without padding', () => {
    const result = build([signal('Ready'), signal('Count', 'PLCOutputInt'), signal('Position', 'PLCOutputFloat'), signal('Ack', 'PLCInputBool'), signal('Speed', 'PLCInputFloat')]);
    expect(result.files.map(f => [f.fileName, f.direction])).toEqual([['Cell_PlcToTwin.gvl', 'Receive'], ['Cell_TwinToPlc.gvl', 'Send']]);
    expect(result.files[0].signals.map(s => s.protocolAddress)).toEqual(['1/0:BOOL', '1/1:DINT', '1/5:REAL']);
    expect(result.files[0].list).toMatchObject({ itemSizes: [1, 4, 4], totalBytes: 9 });
    expect(result.files[0].segments).toEqual([{ subIndex: 0, offset: 0, length: 9, items: 3 }]);
    expect(result.files[1].signals.map(s => [s.type, s.protocolAddress])).toEqual([['PLCInputBool', '2/0:BOOL'], ['PLCInputFloat', '2/1:REAL']]);
  });
  it('selects LREAL globally and ignores originDataType', () => {
    const f = build([signal('Flag'), { ...signal('Real', 'PLCOutputFloat'), originDataType: 'LINT' }, signal('Count', 'PLCOutputInt')], { floatType: 'LREAL' }).files[0];
    expect(f.signals.map(s => s.protocolAddress)).toEqual(['1/0:BOOL', '1/1:LREAL', '1/9:DINT']);
    expect(f.list.itemSizes).toEqual([1, 8, 4]);
    expect(f.list.totalBytes).toBe(13);
  });
  it.each([['REAL', 66, 48], ['LREAL', 102, 60]] as const)('uses %s for a neutral Cell with 39 outputs and 36 inputs', (floatType, outputBytes, inputBytes) => {
    const signals = [
      ...Array.from({ length: 30 }, (_, i) => signal(`OutputFlag${i}`)),
      ...Array.from({ length: 9 }, (_, i) => signal(`OutputValue${i}`, 'PLCOutputFloat')),
      ...Array.from({ length: 32 }, (_, i) => signal(`InputFlag${i}`, 'PLCInputBool')),
      ...Array.from({ length: 3 }, (_, i) => signal(`InputValue${i}`, 'PLCInputFloat')), signal('InputCount', 'PLCInputInt'),
    ];
    const result = build(signals, { floatType });
    expect(result.files.map(f => f.signals.length)).toEqual([39, 36]);
    expect(result.files.map(f => f.list.totalBytes)).toEqual([outputBytes, inputBytes]);
    expect(result.files.map(f => f.telegramCount)).toEqual([1, 1]);
  });
  it('ends exactly at 256 bytes and splits the one-byte overflow at offset 256', () => {
    const full = Array.from({ length: 64 }, (_, i) => signal(`Value${i}`, 'PLCOutputInt'));
    const exact = build(full).files[0];
    expect(exact.list.totalBytes).toBe(256);
    expect(exact.signals[63].protocolAddress).toBe('1/252:DINT');
    expect(exact.segments).toEqual([{ subIndex: 0, offset: 0, length: 256, items: 64 }]);
    expect(exact.telegramCount).toBe(1);
    const overflow = build([...full, signal('Last')]).files[0];
    expect(overflow.signals[64].protocolAddress).toBe('1/256:BOOL');
    expect(overflow.segments).toEqual([{ subIndex: 0, offset: 0, length: 256, items: 64 }, { subIndex: 1, offset: 256, length: 1, items: 1 }]);
    expect(overflow.telegramCount).toBe(2);
  });
  it('splits before a mixed item would cross 256 bytes, without padding the image', () => {
    const f = build([...Array.from({ length: 63 }, (_, i) => signal(`Value${i}`, 'PLCOutputInt')), signal('Flag'), signal('Next', 'PLCOutputFloat'), signal('Tail')]).files[0];
    expect(f.signals.slice(-3).map(s => s.protocolAddress)).toEqual(['1/252:BOOL', '1/253:REAL', '1/257:BOOL']);
    expect(f.segments).toEqual([{ subIndex: 0, offset: 0, length: 253, items: 64 }, { subIndex: 1, offset: 253, length: 5, items: 2 }]);
  });
  it('uses one telegram per elementary item with Pack=false', () => {
    const f = build([signal('Flag'), signal('Count', 'PLCOutputInt'), signal('Value', 'PLCOutputFloat')], { pack: false, floatType: 'LREAL' }).files[0];
    expect(f.segments).toEqual([{ subIndex: 0, offset: 0, length: 1, items: 1 }, { subIndex: 1, offset: 1, length: 4, items: 1 }, { subIndex: 2, offset: 5, length: 8, items: 1 }]);
    expect(f.telegramCount).toBe(3);
    expect(f.list.pack).toBe(false);
  });
  it.each(['Receive', 'Send'] as const)('round trip as %s proves layout equality only, not network settings or model names', direction => {
    // Explicit direction: this proves layout equality only, not network settings or model names.
    const prefix = direction === 'Send' ? 'PLCInput' : 'PLCOutput';
    const f = build([signal('Cell.Flag', `${prefix}Bool`), signal('Cell.Count', `${prefix}Int`), signal('Cell.Value', `${prefix}Float`)], { floatType: 'LREAL' }).files[0];
    const parsed = parseCodesysNvl(f.content, '', direction);
    expect(parsed.list).toEqual(f.list);
    expect(parsed.telegramCount).toBe(f.telegramCount);
    expect(parsed.signals.map(s => [s.protocolAddress, s.dataType, s.type])).toEqual(f.signals.map(s => [s.protocolAddress, s.dataType, s.type]));
    expect(f.signals.map(s => s.name)).toEqual(['Cell.Flag', 'Cell.Count', 'Cell.Value']);
    expect(parsed.signals[0].name).toBe('Cell_Flag');
  });
  it('omits an empty direction, applies exclusions, and accepts boundary list IDs', () => {
    const result = build([signal('Excluded'), signal('Kept', 'PLCInputBool')], { exclude: ['Excluded'], listIdPlcToTwin: 0, listIdTwinToPlc: 65535 });
    expect(result.files).toHaveLength(1);
    expect(result.files[0].signals[0].protocolAddress).toBe('65535/0:BOOL');
  });
});

describe('GVL identifiers and comments', () => {
  it('reports sanitising, reserved words and case-insensitive collisions deterministically', () => {
    const signals = ['VAR_GLOBAL', 'bool', '1 a', 'a-b', 'a.b', 'a_b_2', 'A_B'].map(name => signal(name));
    const forward = build(signals), reverse = build([...signals].reverse());
    expect(Object.fromEntries(forward.files[0].identifiers.map(s => [s.name, s.identifier]))).toEqual({ VAR_GLOBAL: '_VAR_GLOBAL', bool: '_bool', '1 a': '_1_a', a_b_2: 'a_b_2', A_B: 'A_B' });
    expect(new Map(forward.files[0].identifiers.map(s => [s.name, s.identifier]))).toEqual(new Map(reverse.files[0].identifiers.map(s => [s.name, s.identifier])));
    expect(forward.notices).toHaveLength(5);
    expect(forward.notices.filter(n => n.includes('collides'))).toEqual([
      'a-b: omitted because identifier a_b collides with another selected signal (case-insensitive).',
      'a.b: omitted because identifier a_b collides with another selected signal (case-insensitive).',
    ]);
    expect(forward.files[0].signals).toHaveLength(5);
  });
  it('uses local symbols for identifiers and retains runtime model names in the proposal', () => {
    const f = build([{ ...signal('Placement.Run'), localName: 'Run' }]).files[0];
    expect(f.identifiers).toEqual([{ name: 'Placement.Run', identifier: 'Run' }]);
    expect(f.signals[0].name).toBe('Placement.Run');
  });
  it('escapes XML attributes and CDATA, preserves prose and strips address prefixes', () => {
    const prose = 'Ordinary prose & <value> "quoted" ]]> (* nested *)\nsecond line';
    const f = build([signal('Flag', 'PLCOutputBool', prose), signal('Count', 'PLCOutputInt', '%QD4 · Number of items')], { interfaceName: 'Cell & <test> "A"' }).files[0];
    const doc = new DOMParser().parseFromString(f.content, 'application/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.documentElement.getAttribute('Name')).toBe('Cell & <test> "A"_PlcToTwin');
    expect(doc.querySelector('Declarations')?.textContent?.replace(/\r\n/g, '\n')).toContain(`// ${prose.replace('\n', '\n\t// ')}`);
    expect(f.content).toContain(']]]]><![CDATA[>');
    expect(f.content).toContain('// Number of items');
    expect(f.content).not.toContain('%QD4');
    expect(f.content.replace(/\r\n/g, '')).not.toContain('\n');
    expect(parseCodesysNvl(f.content, '', 'Receive').signals).toHaveLength(2);
    expect(doc.querySelector('ProtocolSetting[Name="Port"]')?.getAttribute('Value')).toBe('1203');
    const receiver = build([signal('Ack', 'PLCInputBool')]).files[0];
    expect(receiver.content).toContain('Name="Port" Value="1202"');
  });
});

describe('GVL export validation', () => {
  it.each(['PLCOutputText', 'PLCInputLINT', 'PLCOutputULINT', 'PLCOutputLWORD', 'PLCOutputLTIME', 'PLCOutputDATE', 'PLCOutputTOD', 'PLCOutputDT', 'PLCOutputREAL', 'Unknown'])('rejects %s with a named reason', type => {
    expect(() => build([signal('Rejected', type), signal('Good')])).toThrow(`Rejected: unsupported signal type ${type}`);
  });
  it('rejects empty selection and duplicate or empty names', () => {
    expect(() => build([])).toThrow('No PLC signals selected.');
    expect(() => build([signal('Flag')], { exclude: ['Flag'] })).toThrow('No PLC signals selected.');
    expect(() => build([signal('Flag'), signal('Flag')])).toThrow('Duplicate or empty signal name.');
    expect(() => build([signal(' ')])).toThrow('Duplicate or empty signal name.');
  });
  it.each([
    { listIdPlcToTwin: -1 }, { listIdTwinToPlc: 65536 }, { listIdPlcToTwin: 1.5 }, { listIdPlcToTwin: NaN }, { listIdTwinToPlc: 1 },
    { senderPort: 0 }, { receiverPort: 65536 }, { receiverPort: 1.2 }, { senderPort: Infinity },
    { intervalMs: 0 }, { minGapMs: -1 }, { intervalMs: 2147483648 }, { minGapMs: 2147483648 }, { intervalMs: 1.2 },
    { interfaceName: '' }, { interfaceName: 'Cell\nName' }, { senderAddress: '' }, { senderAddress: '999.0.0.1' }, { senderAddress: 'host/path' },
    { floatType: 'DINT' }, { pack: 'false' }, { exclude: 'Flag' }, { exclude: [7] },
  ])('rejects invalid or oversized options: %j', patch => {
    expect(() => build([signal('Flag')], patch as Partial<GvlExportOptions>)).toThrow();
  });
  it('rejects XML-invalid characters', () => {
    expect(() => build([signal('Flag', 'PLCOutputBool', 'bad\u0001')])).toThrow('Text contains characters invalid in XML.');
  });
  it('rejects payload over 65535 bytes with the parser message', () => {
    expect(() => build(Array.from({ length: 8192 }, (_, i) => signal(`Value${i}`, 'PLCOutputFloat')), { floatType: 'LREAL' })).toThrow('NVL TotalBytes exceeds 65535');
  });
});
