// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import {
  deleteAtPath, formatMuDataPath, getAtPath, hasAtPath, parseMuDataPath, setAtPath,
  type MuDataPathWriteResult,
} from '../src/core/engine/rv-mu-data-path';
import { MU_DATA_MAX_PATH_DEPTH, type MUDataJson, type MUDataPath } from '../src/core/engine/rv-mu-data-doc-types';

function path(text: string): MUDataPath {
  const result = parseMuDataPath(text);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.segments;
}

function written(result: MuDataPathWriteResult): MUDataJson {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

function rejectedUnchanged(value: MUDataJson, operation: () => MuDataPathWriteResult, code = 'mu-data-path'): void {
  const before = structuredClone(value);
  const result = operation();
  expect(result).toMatchObject({ ok: false, code, reason: expect.any(String) });
  expect(value).toStrictEqual(before);
}

describe('MU data path syntax', () => {
  it.each<[string, MUDataPath]>([
    ['', []], ['Code', ['Code']], ['_part2', ['_part2']],
    ['order.items[2].qty', ['order', 'items', 2, 'qty']],
    ['[0][1].id', [0, 1, 'id']], ['items[002]', ['items', 2]],
    ['["order"]["line.id"][0][""]', ['order', 'line.id', 0, '']],
    ['["0"]', ['0']], ['["with space"]', ['with space']],
    ['["a\\\"b\\\\c"]', ['a"b\\c']], ['["\\u00e4\\n"]', ['\u00e4\n']],
    ['["\\ud83d\\ude00"]', ['\ud83d\ude00']],
  ])('parses %j', (text, expected) => {
    expect(parseMuDataPath(text)).toEqual({ ok: true, segments: expected });
  });

  it.each<[string, number]>([
    ['.a', 0], ['1a', 0], [' a', 0], ['a ', 1], ['a\n', 1],
    ['a.', 2], ['a..b', 2], ['a.[0]', 2], ['a[]', 2],
    ['a[-1]', 2], ['a[1.5]', 3], ['a[1', 3], ['a[1]b', 4],
    ['a[ 0]', 2], ["a['b']", 2], ['a[*]', 2],
    ['a["b"', 5], ['a["b', 4], ['a["\\q"]', 4],
    ['a["\\u12x4"]', 7], ['a["b\n"]', 4],
    ['a[9007199254740992]', 2], ['a.__proto__', 2],
    ['["constructor"]', 0], ['a["proto\\u0074ype"]', 1],
    ['["\\ud800"]', 0],
  ])('rejects %j at UTF-16 offset %i without throwing', (text, position) => {
    const result = parseMuDataPath(text);
    expect(result).toMatchObject({ ok: false, code: 'mu-data-path', position, reason: expect.any(String) });
    if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
  });

  it('bounds depth at eight segments', () => {
    const text = Array(MU_DATA_MAX_PATH_DEPTH).fill('a').join('.');
    expect(path(text)).toHaveLength(8);
    expect(parseMuDataPath(`${text}.a`)).toMatchObject({ ok: false, position: text.length + 1 });
  });

  it('round-trips segment lists including quoted and escaped keys', () => {
    const paths: MUDataPath[] = [
      [], ['order', 'items', 2, 'qty'], [0, 1, 'id'], ['0', 0],
      ['', 'a.b', 'with space', 'quote"', 'slash\\', '\n', '\u00e4', '\ud83d\ude00'],
    ];
    for (const segments of paths) expect(path(formatMuDataPath(segments))).toEqual(segments);
  });

  it('formats a canonical readable path and preserves numeric key/index distinctions', () => {
    expect(formatMuDataPath(['order', 'items', 2, 'qty'])).toBe('order.items[2].qty');
    expect(formatMuDataPath(['0', 0, 'a.b', 'tail'])).toBe('["0"][0]["a.b"].tail');
    expect(formatMuDataPath([''])).toBe('[""]');
  });

  it('refuses invalid programmatic format segments', () => {
    const paths: MUDataPath[] = [
      ['__proto__'], ['constructor'], ['prototype'], [-1], [0.5], [Infinity], [NaN],
      ['\ud800'], Array(9).fill('a'),
    ];
    for (const segments of paths) expect(() => formatMuDataPath(segments)).toThrow(TypeError);
  });

  it('shares frozen cached paths and bounds the cache', () => {
    const first = parseMuDataPath('cacheAnchor');
    expect(parseMuDataPath('cacheAnchor')).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    if (first.ok) expect(Object.isFrozen(first.segments)).toBe(true);
    for (let i = 0; i < 200; i++) parseMuDataPath(`cacheEntry${i}`);
    expect(parseMuDataPath('cacheAnchor')).not.toBe(first);
    expect(parseMuDataPath('a.')).toBe(parseMuDataPath('a.'));
  });
});

describe('MU data path reads', () => {
  const data: MUDataJson = { order: { items: [{ qty: 0 }, { qty: null }], done: false, text: '' } };

  it('reads whole documents and borrowed subtrees, including null and falsy values', () => {
    expect(getAtPath(data, [])).toBe(data);
    expect(getAtPath(data, path('order'))).toBe((data as Record<string, MUDataJson>).order);
    for (const [text, expected] of [['order.items[0].qty', 0], ['order.items[1].qty', null], ['order.done', false], ['order.text', '']] as const) {
      expect(getAtPath(data, path(text))).toBe(expected);
      expect(hasAtPath(data, path(text))).toBe(true);
    }
    expect(hasAtPath(null, [])).toBe(true);
    expect(getAtPath(null, [])).toBeNull();
  });

  it.each(['missing', 'order.items[2]', 'order.items[0].qty.x', 'order.items.length', 'order.items["0"]', 'order[0]'])('returns missing for %s', text => {
    expect(getAtPath(data, path(text))).toBeUndefined();
    expect(hasAtPath(data, path(text))).toBe(false);
  });

  it('never reads inherited or forbidden keys, even in manually supplied segments', () => {
    const object = JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"prototype":2}') as MUDataJson;
    for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']) {
      expect(getAtPath(object, [key])).toBeUndefined();
      expect(hasAtPath(object, [key])).toBe(false);
    }
    for (const invalid of [[-1], [NaN], [0.5], Array(9).fill('order')] as MUDataPath[]) {
      expect(hasAtPath(data, invalid)).toBe(false);
    }
  });
});

describe('MU data immutable path writes', () => {
  it('creates intermediate objects and dense lists according to the next segment', () => {
    const original = {};
    const result = written(setAtPath(original, path('order.items[0].qty'), 2));
    expect(result).toStrictEqual({ order: { items: [{ qty: 2 }] } });
    expect(original).toStrictEqual({});
    expect(written(setAtPath(result, path('order.items[1].qty'), 3))).toStrictEqual({ order: { items: [{ qty: 2 }, { qty: 3 }] } });
    expect(written(setAtPath([], path('[0][0]'), true))).toStrictEqual([[true]]);
    expect(written(setAtPath({}, path('["0"]'), 'key'))).toStrictEqual({ 0: 'key' });
  });

  it('replaces elements and whole documents, normalizes -0, and owns its replacement subtree', () => {
    const original = { list: [1, 2], other: true };
    expect(written(setAtPath(original, path('list[0]'), null))).toStrictEqual({ list: [null, 2], other: true });
    const replacement = { z: { number: -0 }, a: [true] };
    const result = written(setAtPath(original, [], replacement));
    expect(result).toStrictEqual({ a: [true], z: { number: 0 } });
    replacement.a.push(false);
    expect(getAtPath(result, path('a'))).toStrictEqual([true]);
    expect(original).toStrictEqual({ list: [1, 2], other: true });
    expect(written(setAtPath(original, [], null))).toBeNull();
  });

  it('accepts arbitrary JSON object shapes, including fields named like operation results', () => {
    const value = { ok: false, reason: 'text', code: 'mu-data-path' };
    expect(written(setAtPath({}, path('payload'), value))).toStrictEqual({ payload: value });
  });

  it('returns the written path and keeps object keys ordered by UTF-16 units', () => {
    const target = path('a');
    const result = setAtPath({ z: 1, m: 2 }, target, 3);
    expect(result).toMatchObject({ ok: true, changedPath: target });
    expect(Object.keys(written(result) as object)).toEqual(['a', 'm', 'z']);
  });

  it.each(['order.items[2].qty', 'order.items[0].qty.x', 'order.items["0"]', 'order.items.name', 'order.done.x', 'order.absent[1].id'])('rejects %s without changing the input deeply', text => {
    const original = { order: { items: [{ qty: 1 }], done: null } };
    rejectedUnchanged(original, () => setAtPath(original, path(text), 5));
  });

  it('rejects gaps in a missing list and a container mismatch at the root', () => {
    const empty = {};
    rejectedUnchanged(empty, () => setAtPath(empty, path('new.items[1].qty'), 1));
    rejectedUnchanged(empty, () => setAtPath(empty, [0], 1));
    rejectedUnchanged(null, () => setAtPath(null, ['a'], 1));
  });

  it('rejects unsafe programmatic segments without mutation', () => {
    const original = { list: [1] };
    for (const segments of [['__proto__', 'polluted'], ['constructor'], ['prototype'], ['list', -1], ['list', 1.5], ['list', NaN], ['\ud800'], Array(9).fill('a')] as MUDataPath[]) {
      rejectedUnchanged(original, () => setAtPath(original, segments, 1));
      rejectedUnchanged(original, () => deleteAtPath(original, segments));
    }
    const payload = JSON.parse('{"__proto__":{"polluted":true}}');
    rejectedUnchanged(original, () => setAtPath(original, ['payload'], payload));
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('rejects invalid replacement values without changing even existing descendants', () => {
    const original = { nested: { value: 1 } };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const invalid of [undefined, NaN, Infinity, () => 1, cyclic, '\ud800']) {
      rejectedUnchanged(original, () => setAtPath(original, path('nested.value'), invalid), 'mu-data-value');
    }
  });

  it('enforces combined depth, list and byte limits without partial updates', () => {
    const original = { a: 1 };
    rejectedUnchanged(original, () => setAtPath(original, Array(8).fill('b'), { extra: true }), 'mu-data-limit');
    const list = Array(256).fill(null) as MUDataJson[];
    expect(written(setAtPath(list, [255], false))).toHaveLength(256);
    rejectedUnchanged(list, () => setAtPath(list, [256], true), 'mu-data-limit');
    rejectedUnchanged(original, () => setAtPath(original, ['b'], 'x'.repeat(257)), 'mu-data-limit');
    const large = { list: Array(15).fill('x'.repeat(256)), tail: 'a' };
    rejectedUnchanged(large, () => setAtPath(large, ['tail'], '\u00e4'.repeat(200)), 'mu-data-limit');
  });

  it('deletes object keys and reports the parent of a shifted list element', () => {
    const original = { order: { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], done: false } };
    const before = structuredClone(original);
    const result = deleteAtPath(original, path('order.items[1]'));
    expect(result).toMatchObject({ ok: true, changedPath: ['order', 'items'] });
    expect(written(result)).toStrictEqual({ order: { items: [{ id: 'a' }, { id: 'c' }], done: false } });
    const field = deleteAtPath(original, path('order.done'));
    expect(field).toMatchObject({ ok: true, changedPath: ['order', 'done'] });
    expect(hasAtPath(written(field), path('order.done'))).toBe(false);
    expect(original).toStrictEqual(before);
    expect(deleteAtPath([1], [0])).toEqual({ ok: true, value: [], changedPath: [], byteDelta: -1 });
  });

  it('rejects empty-path and missing-element deletions without mutation', () => {
    const original = { list: [1], value: null };
    for (const text of ['', 'missing', 'list[1]', 'value.child']) {
      rejectedUnchanged(original, () => deleteAtPath(original, path(text)));
    }
  });
});
