// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { resolveWriteKind } from '../src/core/engine/rv-mu-data-write-kind';
import type { MUDataJson } from '../src/core/engine/rv-mu-data-doc-types';
import type { MUDataType } from '../src/core/engine/rv-mu-data-types';

const path = ['value'];

describe('resolveWriteKind G7 precedence', () => {
  it.each(['Int', 'Float', 'Bool', 'Text'] as MUDataType[])('prefers legacy %s over the existing value', Type => {
    expect(resolveWriteKind({ path, fields: [{ Name: 'value', Type, ShowOnLabel: false }], value: [] })).toBe(Type);
  });

  it.each([[7, 'Float'], [1.5, 'Float'], [true, 'Bool'], ['', 'Text'], [{}, 'Json'], [[], 'Json']] as const)(
    'uses existing value %j after legacy fields', (value, expected) => {
      expect(resolveWriteKind({ path, value: value as MUDataJson })).toBe(expected);
    });

  it('keeps absent and null values unknown', () => {
    for (const value of [undefined, null]) expect(resolveWriteKind({ path, value })).toBeUndefined();
  });

  it('does not mistake a top-level legacy field for a nested path', () => {
    const fields = [{ Name: 'order', Type: 'Text' as const, ShowOnLabel: false }];
    expect(resolveWriteKind({ path: ['order', 'items', 0, 'id.key'], fields, value: 7 })).toBe('Float');
    expect(resolveWriteKind({ path: ['order', 'items', 0, 'missing'], fields })).toBeUndefined();
    expect(resolveWriteKind({ path: ['order'], fields })).toBe('Text');
    expect(resolveWriteKind({ path: [], value: {} })).toBe('Json');
  });
});
