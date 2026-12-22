// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { muDataPathStation } from './helpers/mu-data-path-station';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { canonicalMuDataText } from '../src/core/engine/rv-mu-data-doc-types';

const cleanup: (() => void)[] = [];
const codes = () => getProblems().map(p => p.code);
function world(...args: Parameters<typeof muDataPathStation>) {
  const h = muDataPathStation(...args); cleanup.push(h.dispose); return h;
}
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); resetProblemsForTests(); });

describe('BarcodeReader paths (plan-2396 phase 3)', () => {
  it.each([
    [7, 7, 7, false, ''], [2.5, 0, 2.5, false, ''],
    [true, 0, 0, true, ''], ['code', 0, 0, false, 'code'],
  ] as const)('selects slots by value %s', (value, int, float, bool, text) => {
    const h = world({ Data: JSON.stringify({ value }) }); h.read();
    expect(['DataInt', 'DataFloat', 'DataBool', 'DataText'].map(h.feedback)).toEqual([int, float, bool, text]);
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('ReadCount')).toBe(1);
    expect(codes()).toEqual([]);
  });

  it.each([{ value: { z: 1, a: { z: false, a: 2 } } }, { value: [3, { z: 1, a: true }] }])('publishes canonical subtree JSON', ({ value }) => {
    const h = world({ Data: JSON.stringify({ value }) }); h.read();
    const canonical = canonicalMuDataText(value);
    expect(canonical.ok).toBe(true);
    expect(h.feedback('DataText')).toBe(canonical.ok ? canonical.text : undefined);
    expect(h.feedback('ReadOK')).toBe(true); expect(codes()).toEqual([]);
  });

  it('replaces all data outputs on successful type changes at one path and preserves NoRead values', () => {
    const h = world({ Data: '{"value":"old text"}' });
    const fields = ['DataText', 'DataInt', 'DataFloat', 'DataBool'] as const;
    for (const field of fields) h.reader[field] = h.signal(field, field === 'DataText' ? '' : field === 'DataBool' ? false : 0,
      field === 'DataText' ? 'PLCInputText' : field === 'DataBool' ? 'PLCInputBool' : field === 'DataInt' ? 'PLCInputInt' : 'PLCInputFloat');
    h.reader.reapplyConfig();
    const writes = vi.spyOn(h.signalStore, 'setByPath');
    const cases = [
      ['old text', ['old text', 0, 0, false], ['DataText']],
      [7, ['', 7, 7, false], ['DataText', 'DataInt', 'DataFloat']],
      [2.5, ['', 0, 2.5, false], ['DataInt', 'DataFloat']],
      [true, ['', 0, 0, true], ['DataFloat', 'DataBool']],
      [{ a: 1 }, ['{"a":1}', 0, 0, false], ['DataText', 'DataBool']],
    ] as const;
    for (const [value, expected, changed] of cases) {
      expect(h.store.set(h.part.id, ['value'], value, 'test')).toBe(true);
      writes.mockClear(); h.read();
      expect(fields.map(h.feedback)).toEqual(expected); expect(h.feedback('ReadOK')).toBe(true);
      expect(fields.map(field => h.signalStore.getByPath(h.reader[field]!))).toEqual(expected);
      expect(writes.mock.calls.map(call => call[0])).toEqual(changed.map(field => h.reader[field as typeof fields[number]]));
      writes.mockClear(); h.read(); expect(writes).not.toHaveBeenCalled();
    }
    h.store.delete(h.part.id, ['value'], 'test'); h.read();
    expect(fields.map(h.feedback)).toEqual(['', 0, 0, false]); expect(h.feedback('NoRead')).toBe(true);
    // NoRead retains a non-neutral numeric or Bool result as well.
    for (const value of [7, true]) {
      expect(h.store.set(h.part.id, ['value'], value, 'test')).toBe(true); h.read();
      const before = fields.map(h.feedback);
      h.store.delete(h.part.id, ['value'], 'test'); h.read();
      expect(fields.map(h.feedback)).toEqual(before); expect(h.feedback('NoRead')).toBe(true);
    }
  });

  it.each([['order.items[0].id', 'A'], ['order.items[1].id', 'B'], ['order["key.with.dots"]', 'C']])(
    'reads nested path %s', (Field, expected) => {
      const h = world({ Data: '{"order":{"items":[{"id":"A"},{"id":"B"}],"key.with.dots":"C"}}' }, {}, { Field });
      h.read(); expect(h.feedback('DataText')).toBe(expected); expect(h.feedback('ReadOK')).toBe(true);
    });

  it.each([8, 7, 6])('checks canonical JSON length before publishing (limit %i)', limit => {
    const h = world({ Data: '{"value":{"a":1}}' }); // JSON text length 7.
    h.reader.DataText = h.signal('Json', '', 'PLCInputText'); h.signalStore.setTextLimit('Json', limit);
    h.reader.reapplyConfig();
    const writes: unknown[] = [];
    const off = h.signalStore.subscribeByPath(h.reader.DataText, value => writes.push(value)); cleanup.push(off);
    h.read();
    expect(h.feedback('ReadOK')).toBe(limit === 8); expect(h.feedback('NoRead')).toBe(limit !== 8);
    expect(h.feedback('DataText')).toBe(limit === 8 ? '{"a":1}' : '');
    expect(h.signalStore.getText('Json')).toBe(limit === 8 ? '{"a":1}' : '');
    expect(codes()).toEqual(limit === 8 ? [] : ['mu-data-subtree-too-long']);
    if (limit !== 8) expect(writes).toEqual([]);
  });

  it('keeps ordinary text clamping at the signal boundary', () => {
    const h = world({ Data: '{"value":"abcdef"}' });
    h.reader.DataText = h.signal('Text', '', 'PLCInputText'); h.signalStore.setTextLimit('Text', 3);
    h.reader.reapplyConfig(); h.read();
    expect(h.feedback('ReadOK')).toBe(true); expect(h.signalStore.getText('Text')).toBe('abc');
    expect(codes()).not.toContain('mu-data-subtree-too-long');
  });

  it.each([[3, 8, false], [8, 3, false], [7, 8, false], [8, 7, false], [8, 8, true]] as const)(
    'uses both text boundaries of mapped feedback (target %i, source %i)', (targetLimit, sourceLimit, accepted) => {
      const h = world({ Data: '{"value":{"a":1}}' });
      h.reader.DataText = h.signal('LocalJson', '', 'PLCInputText');
      h.signalStore.setTextLimit('LocalJson', targetLimit); h.reader.reapplyConfig();
      // A provider activates feedback routing for mapped slots; standalone mode
      // deliberately derives them as control slots for legacy embeds.
      const name = h.bindText(h.reader, sourceLimit, 'connect');
      expect(h.bindings.getBindingLiveness('station', 'DataText', '.')).toBe('live');
      h.read();
      expect(h.feedback('ReadOK')).toBe(accepted); expect(h.feedback('NoRead')).toBe(!accepted);
      expect(h.signalStore.getText('LocalJson')).toBe(accepted ? '{"a":1}' : '');
      expect(h.signalStore.getText(name)).toBe(accepted ? '{"a":1}' : '');
      expect(codes()).toEqual(accepted ? [] : ['mu-data-subtree-too-long']);
    });

  it('checks the active direct-feedback limit before publishing cached JSON', () => {
    const h = world({ Data: '{"value":[]}' });
    const name = h.bindText(h.reader, 2); h.read();
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('DataText')).toBe('');
    expect(codes()).toEqual(['mu-data-subtree-too-long']);
    h.signalStore.setTextLimit(name, 3); h.read();
    expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataText')).toBe('[]'); expect(codes()).toEqual([]);
  });

  it.each(['internal', 'connect'] as const)('accepts limit minus one and rejects exactly MaxLength=3 on %s feedback', sourceKind => {
    const h = world({ Data: '{"value":[]}' });
    const name = h.bindText(h.reader, 3, sourceKind); h.read();
    expect(h.feedback('ReadOK')).toBe(true); expect(h.signalStore.getText(name)).toBe('[]');
    expect(h.store.set(h.part.id, ['value'], [1], 'test')).toBe(true); h.read();
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
    expect(h.feedback('DataText')).toBe(''); expect(h.signalStore.getText(name)).toBe('');
    expect(codes()).toEqual(['mu-data-subtree-too-long']);
  });

  it.each(['internal', 'connect'] as const)('rejects partial subtree feedback through a real %s binding', sourceKind => {
    const h = world({ Data: '{"value":{"a":1}}' });
    const name = h.bindText(h.reader, 3, sourceKind);
    expect(h.reader.DataText).toBeNull();
    expect(h.bindings.getBindingLiveness('station', 'DataText', '.')).toBe('live');
    const values: unknown[] = [];
    cleanup.push(h.signalStore.subscribe(name, value => values.push(value)));
    h.read();
    expect(h.feedback('ReadOK')).toBe(false); expect(h.feedback('NoRead')).toBe(true);
    expect(h.signalStore.getText(name)).toBe(''); expect(values).toEqual([]);
    expect(codes()).toEqual(['mu-data-subtree-too-long']);
    h.signalStore.setTextLimit(name, 7); h.reader.reapplyConfig(); h.read();
    expect(h.feedback('NoRead')).toBe(true); expect(h.signalStore.getText(name)).toBe('');
    h.signalStore.setTextLimit(name, 8); h.reader.reapplyConfig(); h.read();
    expect(h.feedback('ReadOK')).toBe(true); expect(h.signalStore.getText(name)).toBe('{"a":1}');
    expect(values).toEqual(['{"a":1}']); expect(codes()).toEqual([]);
  });

  it.each(['reapply', 'reset', 'dispose'] as const)('retires a subtree-length problem on %s', action => {
    const h = world({ Data: '{"value":{}}' });
    h.reader.DataText = h.signal('Json', '', 'PLCInputText'); h.signalStore.setTextLimit('Json', 2);
    h.reader.reapplyConfig(); h.read(); expect(codes()).toEqual(['mu-data-subtree-too-long']);
    if (action === 'reapply') h.reader.reapplyConfig();
    else if (action === 'reset') h.readers.reset();
    else h.readers.clear();
    expect(codes()).toEqual([]);
  });

  it.each(['{}', '{"value":null}'])('reads missing/null as NoRead without a configuration problem', Data => {
    const h = world({ Data }); h.read();
    expect(h.feedback('NoRead')).toBe(true); expect(h.feedback('ReadOK')).toBe(false);
    expect(h.feedback('ReadCount')).toBe(1); expect(h.feedback('DataText')).toBe(''); expect(codes()).toEqual([]);
  });

  it('retains numeric results when a subsequent path is absent', () => {
    const h = world({ Data: '{"value":7}' }); h.read();
    h.reader.Field = 'missing'; h.reader.reapplyConfig(); h.read();
    expect(h.feedback('DataInt')).toBe(7); expect(h.feedback('DataFloat')).toBe(7);
    expect(h.feedback('NoRead')).toBe(true); expect(codes()).toEqual([]);
  });

  it('retains other outputs across path edits and clears them on subsequent reads at that path', () => {
    const h = world({ Data: '{"value":3,"weight":2.5,"accepted":true}' });
    const values = () => ['DataInt', 'DataFloat', 'DataBool'].map(h.feedback);
    h.read();
    for (const Field of ['weight', 'accepted']) {
      h.reader.Field = Field; h.reader.reapplyConfig(); h.read();
    }
    expect(values()).toEqual([3, 2.5, true]);
    h.store.delete(h.part.id, ['accepted'], 'test'); h.read();
    expect(h.feedback('NoRead')).toBe(true); expect(values()).toEqual([3, 2.5, true]);
    expect(h.store.set(h.part.id, ['accepted'], false, 'test')).toBe(true); h.read();
    expect(values()).toEqual([0, 0, false]); expect(h.feedback('ReadOK')).toBe(true);
    expect(codes()).toEqual([]);
  });

  it('rebases the last successful path on same-path reapply', () => {
    const h = world({ Data: '{"value":7}' }); h.read();
    h.reader.reapplyConfig();
    expect(h.store.set(h.part.id, ['value'], true, 'test')).toBe(true); h.read();
    expect(['DataInt', 'DataFloat', 'DataBool'].map(h.feedback)).toEqual([7, 7, true]);
    h.read(); expect(['DataInt', 'DataFloat', 'DataBool'].map(h.feedback)).toEqual([0, 0, true]);
  });

  it.each(['reset', 'dispose'] as const)('clears the last successful path on %s', action => {
    const h = world({ Data: '{"value":7}' }); h.read();
    // Observe the lifecycle state as well as slots, since neutral slots alone
    // cannot reveal a stale path marker before the next successful read.
    expect((h.reader as unknown as { lastSuccessfulPath: unknown }).lastSuccessfulPath).toEqual(['value']);
    if (action === 'reset') h.readers.reset(); else h.readers.clear();
    expect((h.reader as unknown as { lastSuccessfulPath: unknown }).lastSuccessfulPath).toBeNull();
    if (action === 'reset') {
      expect(h.store.set(h.part.id, ['value'], true, 'test')).toBe(true); h.read();
      expect(h.feedback('ReadOK')).toBe(true); expect(h.feedback('DataBool')).toBe(true);
    }
  });

  it('preserves a legacy single-segment text field and trigger default', () => {
    const h = world({ Fields: [{ Name: 'Code', Type: 'Text', Default: 'SN-1', ShowOnLabel: false }] }, {}, { Field: 'Code' });
    expect(h.reader.TriggerOnEnter).toBe(false); expect(h.feedback('ReadCount')).toBe(0);
    h.read(); expect(h.feedback('DataText')).toBe('SN-1'); expect(h.feedback('ReadOK')).toBe(true);
    expect(h.feedback('Busy')).toBe(false); expect(codes()).toEqual([]);
  });

  it('parses only on reapply and uses the new path after an edit', () => {
    const h = world({ Data: '{"value":"old","nested":{"value":"new"}}' });
    // A configured path remains fixed until the standard reapply lifecycle runs.
    h.reader.Field = 'nested.value'; h.read(); expect(h.feedback('DataText')).toBe('old');
    h.reader.reapplyConfig(); h.read(); expect(h.feedback('DataText')).toBe('new');
  });

  it('reports an invalid configured path once, without attempting a read', () => {
    const h = world({}, {}, { Field: 'order..id' });
    expect(codes()).toEqual(['mu-data-path']);
    for (let i = 0; i < 3; i++) { h.read(); h.readers.update(1); }
    expect(codes()).toEqual(['mu-data-path']); expect(h.feedback('ReadCount')).toBe(0);
    h.reader.Field = 'value'; h.reader.reapplyConfig(); expect(codes()).toEqual([]);
  });
});
