// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import { readStringConstraints, stringConstraintRejection as reject } from '../src/core/engine/rv-string-constraints.mjs';

describe('string constraint leaf', () => {
  it('reads only plain and nullable strings, without mutating the property', () => {
    const constraints = { pattern: 'x', patternHint: 'Contains x', minLength: 1, maxLength: 3 };
    for (const type of ['string', ['string', 'null']]) {
      expect(readStringConstraints(Object.freeze({ type, ...constraints }))).toEqual(constraints);
    }
    for (const type of ['number', 'object', ['number', 'null'], undefined]) {
      expect(readStringConstraints({ type, ...constraints })).toEqual({});
    }
  });
  it('returns exact messages in min, max, pattern order', () => {
    expect(reject({ minLength: 1 }, '')).toBe('Must not be empty');
    expect(reject({ minLength: 2, maxLength: 0, pattern: 'z' }, 'x')).toBe('Minimum length is 2');
    expect(reject({ maxLength: 0, pattern: 'z' }, 'x')).toBe('Maximum length is 0');
    expect(reject({ pattern: 'z', patternHint: 'Contains z' }, 'x')).toBe('Contains z');
    expect(reject({ pattern: 'z' }, 'x')).toBe('Must match z');
    expect(reject({}, '')).toBeNull();
    expect(reject({ minLength: 1, maxLength: 2 }, 'ab')).toBeNull();
  });
  it('counts Unicode codepoints', () => {
    expect(reject({ minLength: 1, maxLength: 1 }, '😀')).toBeNull();
    expect(reject({ minLength: 2 }, '😀')).toBe('Minimum length is 2');
    expect(reject({ maxLength: 1 }, '😀a')).toBe('Maximum length is 1');
  });
  it('uses Unicode search semantics without adding anchors', () => {
    expect(reject({ pattern: 'abc' }, 'prefix abc suffix')).toBeNull();
    expect(reject({ pattern: '^.$' }, '😀')).toBeNull();
  });
  it('caches compiled expressions by pattern string', () => {
    const NativeRegExp = globalThis.RegExp;
    const constructor = vi.fn(function(pattern: string, flags: string) { return new NativeRegExp(pattern, flags); });
    vi.stubGlobal('RegExp', constructor);
    try {
      for (let i = 0; i < 3; i++) expect(reject({ pattern: 'cache_test_2454' }, 'cache_test_2454')).toBeNull();
      expect(constructor).toHaveBeenCalledTimes(1);
      expect(constructor).toHaveBeenCalledWith('cache_test_2454', 'u');
    } finally { vi.unstubAllGlobals(); }
  });
  it('enforces the real MUData pattern including a trailing newline', () => {
    const p = odt.$defs.MUData.properties.Fields.items.properties.Name;
    expect(reject(p, 'abc_1')).toBeNull();
    for (const value of ['1abc', 'abc\n', 'abc\r\n', '']) {
      expect(reject(p, value)).toBe('Starts with a letter or underscore, then letters, digits or underscores');
    }
  });
});
