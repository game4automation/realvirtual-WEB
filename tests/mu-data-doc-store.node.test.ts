// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MUDataStore, type MUDataDocumentChange } from '../src/core/engine/rv-mu-data';
import { readMUData, subscribeMUDataChanges, writeMUData } from '../src/core/engine/rv-mu-data-doc-access';
import { canonicalMuDataText, MU_DATA_MAX_BYTES, MU_DATA_TOTAL_MAX_BYTES } from '../src/core/engine/rv-mu-data-doc-types';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const stores: MUDataStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.clear(); clearAllProblems(); vi.restoreAllMocks(); });
function store(): MUDataStore {
  const result = new MUDataStore();
  stores.push(result);
  expect(result.initialize(0, { Fields: [] })).toBe(true);
  return result;
}

describe('MU document store paths', () => {
  it('reads, sets, appends, checks and deletes with text and segment paths', () => {
    const target = store();
    expect(target.set(0, 'order.items[0].id', 'A')).toBe(true);
    expect(target.set(0, ['order', 'items', 1, 'id'], 'B')).toBe(true);
    expect(target.get(0, 'order.items[0].id')).toBe('A');
    expect(target.get(0, ['order', 'items'])).toEqual([{ id: 'A' }, { id: 'B' }]);
    expect(target.has(0, 'order.items[1].id')).toBe(true);
    expect(target.has(0, ['missing'])).toBe(false);
    expect(target.set(0, 'nothing', null)).toBe(true);
    expect(target.has(0, 'nothing')).toBe(true);
    const changed = vi.fn(); target.onDocumentChange(changed);
    expect(target.delete(0, 'order.items[0]', 'delete')).toBe(true);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ id: 0, path: ['order', 'items'], changed: true, writer: 'delete' });
    expect(target.get(0, 'order.items[0].id')).toBe('B');
    expect(target.has(0, 'order.items[1]')).toBe(false);
    expect(target.delete(0, ['nothing'])).toBe(true);
    expect(target.delete(0, ['nothing'])).toBe(false);
    expect(target.delete(0, [])).toBe(false);
    expect(target.delete(0)).toBeUndefined();
    expect(target.size).toBe(0);
  });

  it('keeps documents and notifications unchanged on rejected paths, values and size limits', () => {
    const target = store();
    // 15 strings of 256 bytes plus 197 bytes of text give exactly 4096 canonical bytes.
    const document = { a: Array(15).fill('x'.repeat(256)), b: 'x'.repeat(197) };
    const encoded = canonicalMuDataText(document);
    expect(encoded.ok && encoded.bytes).toBe(MU_DATA_MAX_BYTES);
    expect(target.set(0, [], document)).toBe(true);
    const before = target.snapshot();
    const state = target.inspectForTests(0);
    const changed = vi.fn(); const legacy = vi.fn();
    target.onDocumentChange(changed); target.onChange(legacy);
    for (const [path, value] of [
      [['b'], 'x'.repeat(198)], [['a', 20], 'gap'], [['b', 'nested'], 1],
      [['__proto__'], 1], [['constructor', 'prototype'], 1], [['a', 0], undefined],
    ] as const) {
      expect(target.set(0, path, value)).toBe(false);
      expect(target.inspectForTests(0)).toEqual(state);
    }
    expect(changed).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit', severity: 'warning' }]);
    expect(getProblems()).toHaveLength(1);
    expect(target.snapshot()).toEqual(before);
    expect(target.get(0, [])).toEqual(document);
  });

  it('checks the UTF-8 byte limit for legacy scalar writes before committing', () => {
    const target = store();
    target.initialize(0, { Fields: Array.from({ length: 16 }, (_, i) => ({
      Name: `F${i}`, Type: 'Text' as const, Default: 'x'.repeat(240), ShowOnLabel: false,
    })) });
    const before = target.snapshot();
    const changed = vi.fn(); target.onDocumentChange(changed);
    expect(target.set(0, 'F0', 'ä'.repeat(256), 'writer')).toBe(false);
    expect(target.snapshot()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit', severity: 'warning' }]);
    expect(getProblems()).toHaveLength(1);
  });

  it('warns above the real aggregate budget and continues to accept writes', () => {
    const target = store();
    const document = { payload: Array(15).fill('x'.repeat(256)) };
    const encoded = canonicalMuDataText(document);
    if (!encoded.ok) throw new Error(encoded.reason);
    const count = Math.floor(MU_DATA_TOTAL_MAX_BYTES / encoded.bytes);
    for (let id = 0; id < count; id++) {
      if (id > 0) target.initialize(id, { Fields: [] });
      if (!target.set(id, [], document)) throw new Error(`Rejected document ${id}`);
    }
    expect(getProblems()).toEqual([]);
    target.initialize(count, { Fields: [] });
    const changed = vi.fn(); target.onDocumentChange(changed);
    expect(target.set(count, [], document)).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(getProblems()).toMatchObject([{ code: 'mu-data-limit', severity: 'warning' }]);
    expect(target.get(count, [])).toEqual(document);
    expect(target.set(count, [], document)).toBe(true);
    expect(getProblems()).toHaveLength(1);
    target.delete(count);
    expect(getProblems()).toEqual([]);
  });

  it('delivers once synchronously for every accepted write, including equal values and A -> B -> A', () => {
    const target = store();
    const handle = { active: true, store: target };
    const log: string[] = [];
    const events: MUDataDocumentChange[] = [];
    const off = subscribeMUDataChanges(handle, event => {
      events.push(event);
      log.push(`listener:${readMUData(handle, 0, ['code'])}`);
    });
    for (const value of ['A', 'B', 'A', 'A']) {
      log.push(`before:${value}`);
      writeMUData(handle, 0, ['code'], value, 'writer');
      log.push(`after:${value}`);
    }
    expect(events.map(e => e.changed)).toEqual([true, true, true, false]);
    expect(events.every(e => e.id === 0 && e.path.length === 1 && e.path[0] === 'code' && e.writer === 'writer')).toBe(true);
    expect(log).toEqual(['before:A', 'listener:A', 'after:A', 'before:B', 'listener:B', 'after:B',
      'before:A', 'listener:A', 'after:A', 'before:A', 'listener:A', 'after:A']);
    off(); target.set(0, 'code', 'C'); expect(events).toHaveLength(4);
  });

  it('compares nested values deeply and protects documents from mutations of inputs and outputs', () => {
    const target = store();
    const input = { z: [1, { a: false }], a: null };
    const events: MUDataDocumentChange[] = []; target.onDocumentChange(e => events.push(e));
    target.set(0, ['nested'], input);
    input.z[0] = 99;
    expect(target.set(0, 'nested', { a: null, z: [1, { a: false }] })).toBe(true);
    expect(events.map(e => e.changed)).toEqual([true, false]);
    const output = target.get(0, ['nested', 'z']) as unknown[];
    output[0] = 88;
    expect(target.get(0, ['nested', 'z', 0])).toBe(1);
  });

  it('keeps the old typed one-segment calls and listener signature', () => {
    const target = store();
    target.initialize(0, { Fields: [{ Name: 'Code', Type: 'Text', Default: 'initial', ShowOnLabel: true }] });
    const legacy = vi.fn(); const changed = vi.fn();
    target.onChange(legacy); target.onDocumentChange(changed);
    expect(target.set(0, 'Code', 'new', 'writer')).toBe(true);
    expect(target.set(0, ['Code'], 'new', 'writer')).toBe(true);
    expect(target.get(0, 'Code')).toBe('new');
    expect(target.get(0, ['Code'])).toBe('new');
    expect(legacy).toHaveBeenCalledExactlyOnceWith(0, 'Code', 'new', 'writer');
    expect(changed.mock.calls.map(([e]) => e.changed)).toEqual([true, false]);
    expect(target.set(0, 'Code', 1, 'writer')).toBe(false);
    expect(target.setField(0, 'Unknown', 1, 'writer')).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('finds existing paths, scalar equality, totals and truncation', () => {
    const target = store();
    for (let id = 0; id < 4; id++) {
      if (id > 0) target.initialize(id, { Fields: [] });
      target.set(id, 'order.id', id < 3 ? 'A' : null);
    }
    expect(target.find('order.id', 'A', 2)).toEqual({ matches: [{ muId: 0, value: 'A' }, { muId: 1, value: 'A' }], total: 3, truncated: true });
    expect(target.find(['order', 'id'], null)).toEqual({ matches: [{ muId: 3, value: null }], total: 1, truncated: false });
    expect(target.find('order.id').total).toBe(4);
    expect(target.find('missing').matches).toEqual([]);
    expect(() => target.find('', undefined, 1001)).toThrow(RangeError);
  });

  it('supports unsubscribe and subscribe during document event delivery', () => {
    const target = store();
    const calls: string[] = [];
    let offSecond = () => {};
    target.onDocumentChange(() => {
      calls.push('first'); offSecond();
      target.onDocumentChange(() => calls.push('late'));
    });
    offSecond = target.onDocumentChange(() => calls.push('second'));
    target.set(0, ['value'], 1);
    expect(calls).toEqual(['first']);
    target.set(0, ['value'], 2);
    expect(calls).toEqual(['first', 'first', 'late']);
  });
});
