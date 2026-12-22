// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { muDataPathStation } from './helpers/mu-data-path-station';
import { slotCommand, slotNeutralize } from '../src/core/engine/rv-slot-io';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanup: (() => void)[] = [];
const codes = () => getProblems().map(p => p.code);
function world(...args: Parameters<typeof muDataPathStation>) {
  const h = muDataPathStation(...args); cleanup.push(h.dispose); return h;
}
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); resetProblemsForTests(); });

describe('MUDataWriter paths (plan-2396 phase 3)', () => {
  it('reads ValueInt for an existing number when ValueFloat is unbound', () => {
    const h = world({ Data: '{"value":1.5}' }, { Source: 'Signal' });
    h.writer.ValueInt = h.signal('Integer', 7, 'PLCOutputInt'); h.writer.reapplyConfig();
    h.write(); expect(h.store.get(h.part.id, ['value'])).toBe(7);
    expect(h.written()).toBe(true); expect(codes()).toEqual([]);
    h.write(); expect(h.store.get(h.part.id, ['value'])).toBe(7);
  });

  it('prefers ValueFloat when both numeric slots are bound for an existing number', () => {
    const h = world({ Data: '{"value":1}' }, { Source: 'Signal' });
    slotCommand(h.writer, 'ValueInt', 7); slotCommand(h.writer, 'ValueFloat', 2.5);
    h.write(); expect(h.store.get(h.part.id, ['value'])).toBe(2.5);
    expect(h.written()).toBe(true); expect(codes()).toEqual([]);
  });

  it('still requires ValueFloat for a legacy Float field with only ValueInt bound', () => {
    const h = world({ Fields: [{ Name: 'value', Type: 'Float', Default: 1.5, ShowOnLabel: false }] }, { Source: 'Signal' });
    slotCommand(h.writer, 'ValueInt', 7); h.write();
    expect(h.store.get(h.part.id, ['value'])).toBe(1.5); expect(h.written()).toBe(false);
    expect(codes()).toContain('mu-data-missing-value-signal');
    expect(getProblems().some(p => p.detail?.includes('Bind the Value slot matching'))).toBe(true);
  });

  it.each([['Json', 4], ['Text', '4']] as const)('reads Constant at a missing path by TextAs=%s', (TextAs, expected) => {
    const h = world({}, { Field: 'new.value', Constant: '4', TextAs });
    h.write(); expect(h.store.get(h.part.id, ['new', 'value'])).toBe(expected);
    expect(h.written()).toBe(true); expect(codes()).toEqual([]);
  });


  it('creates intermediate objects and lists, updates a path and appends without gaps', () => {
    const h = world({}, { Field: 'order.items[0].id', Constant: 'A' });
    const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    h.write(); expect(h.store.get(h.part.id, [])).toEqual({ order: { items: [{ id: 'A' }] } });
    expect(h.written()).toBe(true); expect(changes).toHaveBeenCalledTimes(1);
    expect(changes.mock.calls[0][0].writer).toBe(`component:MUDataWriter:${h.writer.node.uuid}`);
    h.writer.Constant = 'B'; h.write();
    expect(h.store.get(h.part.id, ['order', 'items', 0, 'id'])).toBe('B');
    h.writer.Field = 'order.items[1].id'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['order', 'items'])).toEqual([{ id: 'B' }, { id: 'B' }]);
    const before = h.store.get(h.part.id, []);
    h.writer.Field = 'order.items[3].id'; h.writer.reapplyConfig(); h.write();
    expect(h.written()).toBe(false); expect(h.store.get(h.part.id, [])).toEqual(before);
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it('creates an undeclared single-segment key while legacy fields stay strict', () => {
    const h = world({ Fields: [{ Name: 'Count', Type: 'Int', Default: 0, ShowOnLabel: false }] },
      { Field: 'newKey', Constant: 'new' });
    h.write(); expect(h.store.get(h.part.id, ['newKey'])).toBe('new'); expect(h.written()).toBe(true);
    expect(h.store.setField(h.part.id, 'stillUnknown', 1, 'old-api')).toBe(false);
    h.writer.Field = 'Count'; h.writer.Constant = '1.5'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['Count'])).toBe(0); expect(h.written()).toBe(false);
    expect(codes()).toContain('mu-data-invalid-constant');
  });

  it('writes SimTime from the engine clock at each trigger', () => {
    const h = world({}, { Field: 'timing.seconds', Source: 'SimTime' });
    h.clock.now = 12.75;
    h.write(); expect(h.store.get(h.part.id, ['timing', 'seconds'])).toBe(12.75);
    expect(h.written()).toBe(true);
    // Ticks and repeated triggers do not advance the supplied clock.
    for (let i = 0; i < 3; i++) h.writers.update();
    h.write(); expect(h.store.get(h.part.id, ['timing', 'seconds'])).toBe(12.75);
    h.clock.now = 28.5; h.write(); expect(h.store.get(h.part.id, ['timing', 'seconds'])).toBe(28.5);
    h.clock.now = 0; h.write(); expect(h.store.get(h.part.id, ['timing', 'seconds'])).toBe(0);
    expect(codes()).toEqual([]);
  });

  it.each(['Constant', 'Signal'] as const)('uses TextAs=Json for unknown targets from %s', Source => {
    const h = world({}, { Source, TextAs: 'Json', Field: 'order.payload', Constant: '{"z":[1,true,null],"a":2}' });
    if (Source === 'Signal') slotCommand(h.writer, 'ValueText', h.writer.Constant);
    h.write(); expect(h.store.get(h.part.id, ['order', 'payload'])).toEqual({ a: 2, z: [1, true, null] });
    expect(h.written()).toBe(true); expect(codes()).toEqual([]);
  });

  it.each(['Constant', 'Signal'] as const)('keeps TextAs=Text as the unknown-target default for %s', Source => {
    const h = world({}, { Source, Constant: '{"a":1}' });
    if (Source === 'Signal') slotCommand(h.writer, 'ValueText', h.writer.Constant);
    h.write(); expect(h.store.get(h.part.id, ['value'])).toBe('{"a":1}'); expect(codes()).toEqual([]);
  });

  it.each(['Constant', 'Signal'] as const)('rejects invalid JSON from %s atomically', Source => {
    const h = world({}, { Source, TextAs: 'Json', Constant: '{"a":' });
    if (Source === 'Signal') slotCommand(h.writer, 'ValueText', h.writer.Constant);
    const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    h.write(); expect(h.store.get(h.part.id, [])).toEqual({}); expect(h.written()).toBe(false);
    expect(codes()).toContain('mu-data-invalid-json'); expect(changes).not.toHaveBeenCalled();
  });

  it.each([['12', true], ['123', false], ['12345', false]] as const)(
    'checks JSON signal length after upstream clamping: %s', (text, accepted) => {
      const h = world({}, { Source: 'Signal', TextAs: 'Json' });
      h.writer.ValueText = h.signal('JsonSource', '', 'PLCOutputText');
      h.signalStore.setTextLimit('JsonSource', 3); h.writer.reapplyConfig();
      const controller = h.signalStore.createWriter('test:controller', 'plugin');
      controller.setByPath(h.writer.ValueText, text);
      expect(h.signalStore.getText('JsonSource')).toBe(text.slice(0, 3));
      h.write(); expect(h.written()).toBe(accepted);
      expect(h.store.get(h.part.id, [])).toEqual(accepted ? { value: 12 } : {});
      expect(codes().includes('mu-data-subtree-too-long')).toBe(!accepted);
    });

  it('applies the default signal cap to a direct JSON value and accepts a retry', () => {
    const h = world({}, { Source: 'Signal', TextAs: 'Json' });
    slotCommand(h.writer, 'ValueText', ' '.repeat(4095) + '1'); h.write();
    expect(h.written()).toBe(false); expect(codes()).toContain('mu-data-subtree-too-long');
    slotCommand(h.writer, 'ValueText', ' '.repeat(4094) + '1'); h.write();
    expect(h.written()).toBe(true); expect(h.store.get(h.part.id, ['value'])).toBe(1); expect(codes()).toEqual([]);
  });

  it.each([[3, 8, '12345', false], [8, 3, '12345', false], [3, 8, '123', false],
    [8, 3, '123', false], [3, 8, '12', true], [8, 3, '12', true]] as const)(
    'checks mapped JSON before parsing (target %i, source %i, sent %s)', (targetLimit, sourceLimit, text, accepted) => {
      const h = world({}, { Source: 'Signal', TextAs: 'Json' });
      h.writer.ValueText = h.signal('LocalJson', '', 'PLCOutputText');
      h.signalStore.setTextLimit('LocalJson', targetLimit); h.writer.reapplyConfig();
      const name = h.bindText(h.writer, sourceLimit);
      expect(h.bindings.getBindingLiveness('station', 'ValueText', '.')).toBe('live');
      const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
      h.signalStore.createWriter('test:controller', 'plugin').set(name, text);
      h.bindings.tick(0); h.write();
      expect(h.written()).toBe(accepted);
      expect(h.store.get(h.part.id, [])).toEqual(accepted ? { value: 12 } : {});
      expect(changes).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(codes().filter(code => code?.startsWith('mu-data-'))).toEqual(accepted ? [] : ['mu-data-subtree-too-long']);
      // SignalStore independently reports actual clamping at either boundary.
      expect(codes().filter(code => !code?.startsWith('mu-data-'))).toEqual(
        text.length > Math.min(targetLimit, sourceLimit) ? ['signal-text-truncated'] : []);
    });

  it.each(['internal', 'connect'] as const)('checks the real %s binding limit when ValueText has no reference', sourceKind => {
    const h = world({}, { Source: 'Signal', TextAs: 'Json' });
    const name = h.bindText(h.writer, 3, sourceKind);
    expect(h.writer.ValueText).toBeNull();
    expect(h.bindings.getBindingLiveness('station', 'ValueText', '.')).toBe('live');
    const controller = h.signalStore.createWriter('test:controller', 'plugin');
    const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    controller.set(name, '12345'); h.write();
    expect(h.signalStore.getText(name)).toBe('123');
    expect(h.store.get(h.part.id, [])).toEqual({}); expect(changes).not.toHaveBeenCalled();
    expect(h.written()).toBe(false);
    expect(codes()).toEqual(expect.arrayContaining(['mu-data-subtree-too-long', 'signal-text-truncated']));
    controller.set(name, '123'); h.write();
    expect(h.written()).toBe(false); expect(changes).not.toHaveBeenCalled();
    controller.set(name, '12'); h.write();
    expect(h.signalStore.getText(name)).toBe('12');
    expect(h.store.get(h.part.id, ['value'])).toBe(12); expect(h.written()).toBe(true);
    expect(codes().filter(code => code?.startsWith('mu-data-'))).toEqual([]);
    // The store's earlier warning persists until the signal is removed/cleared.
    expect(codes()).toEqual(['signal-text-truncated']);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it.each(['internal', 'connect'] as const)('accepts a fresh limit-minus-one value without a store warning on %s', sourceKind => {
    const h = world({}, { Source: 'Signal', TextAs: 'Json' });
    const name = h.bindText(h.writer, 3, sourceKind);
    const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    h.signalStore.createWriter('test:controller', 'plugin').set(name, '12'); h.write();
    expect(h.signalStore.getText(name)).toBe('12'); expect(h.written()).toBe(true);
    expect(h.store.get(h.part.id, ['value'])).toBe(12);
    expect(changes).toHaveBeenCalledTimes(1); expect(codes()).toEqual([]);
  });

  it.each(['ValueInt', 'ValueFloat', 'ValueBool', 'ValueText'] as const)('infers the unknown type from one bound %s', slot => {
    const h = world({}, { Source: 'Signal' });
    const value = slot === 'ValueBool' ? false : slot === 'ValueText' ? '' : slot === 'ValueFloat' ? 1.5 : 7;
    slotCommand(h.writer, slot, value); h.write();
    expect(h.store.get(h.part.id, ['value'])).toBe(value); expect(h.written()).toBe(true); expect(codes()).toEqual([]);
  });

  it('rejects zero or two bound slots, then writes after a binding is removed', () => {
    const h = world({}, { Source: 'Signal' });
    const changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    h.write(); expect(codes()).toEqual(['mu-data-writer-ambiguous']); expect(h.written()).toBe(false);
    slotCommand(h.writer, 'ValueInt', 7); slotCommand(h.writer, 'ValueText', 'wrong'); h.write();
    expect(codes()).toEqual(['mu-data-writer-ambiguous']); expect(h.store.get(h.part.id, [])).toEqual({});
    expect(changes).not.toHaveBeenCalled();
    slotNeutralize(h.writer, 'ValueText'); h.write();
    expect(h.store.get(h.part.id, ['value'])).toBe(7); expect(changes).toHaveBeenCalledTimes(1);
    expect(codes()).toEqual([]); expect(h.written()).toBe(true);
  });

  it('counts wired slots even if their values have not been set directly', () => {
    const h = world({}, { Source: 'Signal' });
    h.writer.ValueInt = h.signal('Integer', 8, 'PLCOutputInt'); h.writer.reapplyConfig();
    h.write(); expect(h.store.get(h.part.id, ['value'])).toBe(8); expect(h.written()).toBe(true);
  });


  it.each([{ value: true }, { value: {} }, { value: [] }])('rejects Counter on Bool/Json %j without advancing', ({ value }) => {
    const h = world({ Data: JSON.stringify({ value }) }, { Source: 'Counter', CounterStart: 7 });
    h.write(); expect(h.written()).toBe(false); expect(h.store.get(h.part.id, ['value'])).toEqual(value);
    expect(codes()).toContain('mu-data-type-mismatch');
    h.writer.Field = 'accepted'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['accepted'])).toBe(7); expect(h.written()).toBe(true);
    h.write(); expect(h.store.get(h.part.id, ['accepted'])).toBe(8);
  });

  it('keeps decimal Counter text for an existing Text target', () => {
    const h = world({ Data: '{"nested":{"code":"initial"}}' }, { Field: 'nested.code', Source: 'Counter', CounterStart: 7 });
    h.write(); expect(h.store.get(h.part.id, ['nested', 'code'])).toBe('7');
    h.write(); expect(h.store.get(h.part.id, ['nested', 'code'])).toBe('8'); expect(codes()).toEqual([]);
  });

  it('keeps known Text and numeric target types ahead of TextAs', () => {
    const h = world({ Data: '{"text":"old","numeric":0}' }, { Field: 'text', TextAs: 'Json', Constant: '{"a":1}' });
    h.write(); expect(h.store.get(h.part.id, ['text'])).toBe('{"a":1}');
    h.writer.Field = 'numeric'; h.writer.Constant = '1.25'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['numeric'])).toBe(1.25); expect(codes()).toEqual([]);
  });

  it('rejects a JSON subtree exceeding the remaining path depth with a problem', () => {
    const h = world({}, { Field: 'a.b.c.d.e.f.g.h', TextAs: 'Json', Constant: '{"tooDeep":1}' });
    h.write(); expect(h.store.get(h.part.id, [])).toEqual({}); expect(h.written()).toBe(false);
    expect(codes()).toContain('mu-data-limit');
  });

  it.each(['reapply', 'reset', 'dispose'] as const)('retires ambiguous and JSON problems on %s', action => {
    const h = world({}, { Source: 'Signal', TextAs: 'Json' });
    h.write(); expect(codes()).toContain('mu-data-writer-ambiguous');
    slotCommand(h.writer, 'ValueText', '{'); h.write(); expect(codes()).toContain('mu-data-invalid-json');
    if (action === 'reapply') h.writer.reapplyConfig();
    else if (action === 'reset') h.writers.reset();
    else h.writers.clear();
    expect(codes()).toEqual([]);
  });


  it.each(['Counter', 'Pattern'] as const)('retains the document and %s counter on a 4096-byte rejection', Source => {
    // 31 * (two quotes + 64 two-byte characters) + commas + root syntax = 4070 B.
    const Data = JSON.stringify({ pad: Array.from({ length: 31 }, () => 'ä'.repeat(64)) });
    expect(new TextEncoder().encode(Data).length).toBe(4070);
    const h = world({ Data }, { Source, Field: 'x'.repeat(80), CounterStart: 9, Pattern: 'SN-{counter}' });
    const before = h.store.get(h.part.id, []), changes = vi.fn(); cleanup.push(h.store.onDocumentChange(changes));
    h.write(); expect(h.store.get(h.part.id, [])).toEqual(before); expect(h.written()).toBe(false);
    expect(codes()).toContain('mu-data-limit'); expect(changes).not.toHaveBeenCalled();
    h.writer.Field = 'ok'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['ok'])).toBe(Source === 'Counter' ? 9 : 'SN-9');
    expect(h.written()).toBe(true); expect(changes).toHaveBeenCalledTimes(1);
  });

  it('applies a new Field only through reapplyConfig', () => {
    const h = world({}, { Constant: 'first' }); h.write();
    h.writer.Field = 'nested.new'; h.writer.Constant = 'second'; h.write();
    expect(h.store.get(h.part.id, ['value'])).toBe('second'); expect(h.store.get(h.part.id, ['nested'])).toBeUndefined();
    h.writer.reapplyConfig(); h.write(); expect(h.store.get(h.part.id, ['nested', 'new'])).toBe('second');
  });

  it('keeps an invalid path as a component problem, then recovers on reapply', () => {
    const h = world({}, { Field: 'order[-1].id' });
    for (let i = 0; i < 3; i++) h.write();
    expect(h.store.get(h.part.id, [])).toEqual({}); expect(h.written()).toBe(false); expect(codes()).toEqual(['mu-data-path']);
    h.writer.Field = 'valid.id'; h.writer.reapplyConfig(); h.write();
    expect(h.store.get(h.part.id, ['valid', 'id'])).toBe(''); expect(codes()).toEqual([]);
  });
});
