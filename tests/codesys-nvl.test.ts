import { describe, it, expect } from 'vitest';
import { parseCodesysNvl } from '../src/core/import/codesys-nvl';
import fixture from './fixtures/codesys-nvl/receiver.gvl?raw';
const gvl = (text: string, settings = '') => `<GVL><Declarations><![CDATA[VAR_GLOBAL ${text} END_VAR]]></Declarations><NetvarSettings>${settings}</NetvarSettings></GVL>`;
describe('CODESYS NVL elementary layout', () => {
  it('matches the accepted CONNECT receiver fixture', () => {
    const p = parseCodesysNvl(fixture); expect(p.list.listId).toBe(102); expect(p.list.totalBytes).toBe(336); expect(p.list.itemSizes).toHaveLength(156); expect(p.telegramCount).toBe(2);
    expect(p.signals.at(-1)?.protocolAddress).toBe('102/332:UDINT');
  });
  it('handles comments, initial values, shared declarations and multidimensional arrays', () => {
    const p = parseCodesysNvl(gvl('(* comment *) a,b : INT := 2; // line\n c: ARRAY[1..3,0..1] OF BOOL; text:STRING;'));
    expect(p.list.itemSizes).toEqual([2, 2, 1, 1, 1, 1, 1, 1, 81]); expect(p.signals[2].name).toBe('c[1,0]'); expect(p.signals.at(-1)?.protocolAddress).toBe('1/10:STRING(80)');
  });
  it('expands structures and enums; reports missing types with variable name', () => {
    expect(() => parseCodesysNvl(gvl('status: State;'))).toThrow(/status/);
    const p = parseCodesysNvl(gvl('status: State;'), 'TYPE State: STRUCT x:INT; y:Mode; END_STRUCT END_TYPE TYPE Mode:(Idle,Run); END_TYPE');
    expect(p.signals.map(s => s.name)).toEqual(['status.x', 'status.y']); expect(p.list.itemSizes).toEqual([2, 2]);
  });
  it('reserves unsupported types without changing later offsets', () => {
    const p = parseCodesysNvl(gvl('reserved:LINT; value:REAL;')); expect(p.signals[0].protocolAddress).toBe('1/8:REAL'); expect(p.notices).toHaveLength(1);
  });
  it('imports timing and warnings', () => {
    const p = parseCodesysNvl(gvl('a:INT;', '<Interval>T#1s50ms</Interval><MinGap>T#20ms</MinGap><Checksum>TRUE</Checksum><Acknowledge>TRUE</Acknowledge>'));
    expect(p.list.intervalMs).toBe(1050); expect(p.notices).toHaveLength(2);
  });
  it('rejects oversized elementary items and total size', () => {
    expect(() => parseCodesysNvl(gvl('a:STRING(256);'))).toThrow(/256/);
    expect(() => parseCodesysNvl(gvl('a:ARRAY[0..8191] OF LREAL;'))).toThrow(/65535/);
  });
});
it('counts no-pack telegrams per elementary item and accepts exactly 256 bytes', () => {
  const p = parseCodesysNvl(gvl('items:ARRAY[0..2] OF INT; txt:STRING(255);', '<Pack>False</Pack>'));
  expect(p.telegramCount).toBe(4);
  expect(p.list.itemSizes).toEqual([2,2,2,256]);
});
it('preserves semicolons and comment markers inside initialized strings', () => {
  const p = parseCodesysNvl(gvl("text:STRING(10) := 'a;(*x*)'; (* outer (* inner *) *) tail:INT;"));
  expect(p.signals.map(s=>s.protocolAddress)).toEqual(['1/0:STRING(10)','1/11:INT']);
});

it('reads TYPE declarations from the CODESYS .export text document shape', () => {
  const xml = '<ExportFile><Single Name="TextBlobForSerialisation" Type="string">TYPE Shape : STRUCT Flag:BOOL; Value:LREAL; END_STRUCT END_TYPE</Single></ExportFile>';
  const p = parseCodesysNvl(gvl('sample:Shape;'), xml);
  expect(p.list.itemSizes).toEqual([1,8]);
  expect(p.signals[1].protocolAddress).toBe('1/1:LREAL');
});
