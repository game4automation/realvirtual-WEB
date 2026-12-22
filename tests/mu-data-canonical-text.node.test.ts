// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import {
  canonicalMuDataText, MU_DATA_LIMITS, MU_DATA_MAX_BYTES, MU_DATA_TOTAL_MAX_BYTES,
  MU_DATA_MAX_PATH_DEPTH, MU_DATA_MAX_LIST_LENGTH,
} from '../src/core/engine/rv-mu-data-doc-types';

function canonical(value: unknown): { text: string; bytes: number } {
  const result = canonicalMuDataText(value);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

function nested(depth: number): unknown {
  let value: unknown = null;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

describe('MU data canonical JSON text', () => {
  it('declares the spike budgets without changing legacy text limits', () => {
    expect(MU_DATA_MAX_BYTES).toBe(4096);
    expect(MU_DATA_TOTAL_MAX_BYTES).toBe(12 * 1024 * 1024);
    expect(MU_DATA_LIMITS).toEqual({ bytes: 4096, totalBytes: 12 * 1024 * 1024, depth: 8, listLength: 256, textLength: 256, labelPaths: 6 });
  });

  it('sorts keys recursively, with no whitespace and no locale-dependent comparison', () => {
    const first = { z: [{ z: 2, a: 1 }], a: { b: false, a: null } };
    const second = { a: { a: null, b: false }, z: [{ a: 1, z: 2 }] };
    expect(canonical(first)).toEqual(canonical(second));
    expect(canonical(first).text).toBe('{"a":{"a":null,"b":false},"z":[{"a":1,"z":2}]}');
    expect(canonical({ '\u00e4': 1, z: 2, A: 3 }).text).toBe('{"A":3,"z":2,"\u00e4":1}');
    expect(Object.keys(first)).toEqual(['z', 'a']);
  });

  it('sorts integer-looking keys lexically rather than using JSON.stringify enumeration order', () => {
    expect(canonical({ 2: 'two', 10: 'ten', 1: 'one' }).text).toBe('{"1":"one","10":"ten","2":"two"}');
  });

  it.each<[unknown, string]>([
    [null, 'null'], [true, 'true'], [false, 'false'], [0, '0'], [-0, '0'],
    [1.25, '1.25'], [Number.MAX_SAFE_INTEGER, '9007199254740991'],
    [2 ** 53, '9007199254740992'], [-(2 ** 53), '-9007199254740992'],
    ['', '""'], ['quote" slash\\ newline\n', '"quote\\\" slash\\\\ newline\\n"'],
    [[], '[]'], [{}, '{}'], [[null, false, 0, ''], '[null,false,0,""]'],
  ])('encodes %j as %s', (value, expected) => {
    expect(canonical(value).text).toBe(expected);
  });

  it('accepts null-prototype objects and repeated subtrees that are not cycles', () => {
    const empty = Object.create(null);
    empty.z = 1;
    empty.a = false;
    expect(canonical(empty).text).toBe('{"a":false,"z":1}');
    const shared = { value: 1 };
    expect(canonical({ a: shared, b: shared }).text).toBe('{"a":{"value":1},"b":{"value":1}}');
  });

  it.each([
    NaN, Infinity, -Infinity, 2 ** 53 + 2, -(2 ** 53 + 2),
    undefined, () => 1, Symbol('value'), 1n, { a: undefined }, [undefined],
    { a: () => 1 }, { a: Infinity }, new Date(0), new Map(), new Set(), /value/,
    '\ud800', '\udc00', 'a\ud800b', { ['\ud800']: 1 },
  ].map(value => ({ value })))('rejects unsupported value $value instead of losing or coercing data', ({ value }) => {
    expect(canonicalMuDataText(value)).toMatchObject({ ok: false, code: 'mu-data-value', reason: expect.any(String) });
  });

  it('rejects cycles in objects and arrays without changing the input', () => {
    const object: Record<string, unknown> = {};
    object.self = object;
    const array: unknown[] = [];
    array.push(array);
    for (const value of [object, array]) expect(canonicalMuDataText(value)).toMatchObject({ ok: false, code: 'mu-data-value' });
    expect(object.self).toBe(object);
    expect(array[0]).toBe(array);
  });

  it('rejects getters, toJSON methods, symbol keys, hidden properties and non-dense arrays', () => {
    let called = false;
    const getter = { get value() { called = true; return 1; } };
    const serializer = { toJSON() { called = true; return {}; } };
    const hidden = Object.defineProperty({}, 'value', { value: 1 });
    const extra = Object.assign([1], { extra: true });
    const symbol = { [Symbol('key')]: 1 };
    for (const value of [getter, serializer, hidden, Array(1), extra, symbol]) {
      expect(canonicalMuDataText(value)).toMatchObject({ ok: false, code: 'mu-data-value' });
    }
    expect(called).toBe(false);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects forbidden key %s at any depth', key => {
    const object = JSON.parse(`{"safe":[{"${key}":1}]}`);
    expect(canonicalMuDataText(object)).toMatchObject({ ok: false, code: 'mu-data-path' });
  });

  it('accepts the depth, list and text boundaries and rejects their successors', () => {
    canonical(nested(MU_DATA_MAX_PATH_DEPTH));
    expect(canonicalMuDataText(nested(MU_DATA_MAX_PATH_DEPTH + 1))).toMatchObject({ ok: false, code: 'mu-data-limit' });
    canonical(Array(MU_DATA_MAX_LIST_LENGTH).fill(false));
    expect(canonicalMuDataText(Array(MU_DATA_MAX_LIST_LENGTH + 1).fill(false))).toMatchObject({ ok: false, code: 'mu-data-limit' });
    canonical('x'.repeat(256));
    expect(canonicalMuDataText('x'.repeat(257))).toMatchObject({ ok: false, code: 'mu-data-limit' });
  });

  it('counts canonical text as UTF-8 bytes, including keys, escaping and surrogate pairs', () => {
    const text = canonical({ '\u00e4': '\u00e9\ud83d\ude00\n' });
    expect(text.text).toBe('{"\u00e4":"\u00e9\ud83d\ude00\\n"}');
    expect(text.bytes).toBe(Buffer.byteLength(text.text, 'utf8'));
    expect(text.bytes).toBe(17);
    expect(text.bytes).toBeGreaterThan(text.text.length);
    expect(canonical('\u00e9'.repeat(100)).bytes).toBe(202);
  });

  it('accepts exactly 4096 bytes and rejects 4097 without returning partial text', () => {
    const value = Array.from({ length: 16 }, (_, i) => 'x'.repeat(i === 15 ? 207 : 256));
    expect(canonical(value).bytes).toBe(4096);
    const before = [...value];
    value[15] += 'x';
    const result = canonicalMuDataText(value);
    expect(result).toMatchObject({ ok: false, code: 'mu-data-limit' });
    expect(result).not.toHaveProperty('text');
    expect(value.slice(0, 15)).toEqual(before.slice(0, 15));
    expect(value[15]).toBe(`${before[15]}x`);
  });

  it('uses UTF-8 rather than character length to reject oversized Unicode documents', () => {
    const value = Array(9).fill('\u00e4'.repeat(256));
    expect(JSON.stringify(value).length).toBeLessThan(MU_DATA_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).toBeGreaterThan(MU_DATA_MAX_BYTES);
    expect(canonicalMuDataText(value)).toMatchObject({ ok: false, code: 'mu-data-limit' });
  });
});
