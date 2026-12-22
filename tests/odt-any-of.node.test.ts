// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import { deriveAnyOfRange } from '../src/core/engine/rv-odt-any-of';

describe('const-or-range anyOf derivation', () => {
  it('recognizes either branch order', () => {
    const branches = [{ const: 0 }, { minimum: 10, maximum: 120 }];
    for (const anyOf of [branches, [...branches].reverse()]) {
      expect(deriveAnyOfRange({ anyOf })).toEqual({ unsetValue: 0, min: 10, max: 120 });
    }
  });
  it('retains the property maximum when the range has none', () => {
    expect(deriveAnyOfRange({ maximum: 50, anyOf: [{ const: -1 }, { minimum: 1 }] }))
      .toEqual({ unsetValue: -1, min: 1, max: 50 });
  });
  it.each([
    {}, { anyOf: [{ const: 0 }] },
    { anyOf: [{ const: '0' }, { minimum: 1 }] },
    { anyOf: [{ const: 0 }, { maximum: 10 }] },
    { anyOf: [{ const: 0 }, { minimum: 1 }, { const: -1 }] },
    { anyOf: [{ const: 0 }, { minimum: 1, enum: [1, 2] }] },
    { anyOf: [{ const: 0 }, { minimum: 1, type: 'string' }] },
  ])('ignores unsupported forms: %j', property => {
    expect(deriveAnyOfRange(property)).toBeUndefined();
  });
});


describe('outer anyOf constraints', () => {
  const anyOf = [{ const: 0 }, { minimum: 10, maximum: 100 }];
  it('intersects both outer bounds', () => {
    expect(deriveAnyOfRange({ minimum: 20, maximum: 50, anyOf: [{ const: 25 }, { minimum: 10, maximum: 100 }] }))
      .toEqual({ unsetValue: 25, min: 20, max: 50 });
  });
  it.each([
    { type: 'integer', anyOf: [{ const: 0.5 }, { minimum: 1 }] },
    { enum: [1, 2], anyOf },
    // The sentinel passes, but an ordinary range candidate violates these constraints.
    { enum: [0, 10], anyOf },
    { multipleOf: 2, anyOf },
    { exclusiveMaximum: 50, anyOf },
    { exclusiveMinimum: -1, anyOf },
    { minimum: 20, anyOf },
    { maximum: -1, anyOf },
    { exclusiveMinimum: 0, anyOf },
    { exclusiveMaximum: 0, anyOf },
    { multipleOf: 2, anyOf: [{ const: -1 }, { minimum: 1 }] },
    { type: 'number', anyOf: [{ const: 0 }, { type: 'integer', minimum: 1 }] },
  ])('declines unrepresentable constraints %j', property => {
    expect(deriveAnyOfRange(property)).toBeUndefined();
  });
});


it.each([
  ['SpeedFactor', 0.01, 100], ['CameraFov', 10, 120], ['CameraOrthoHeight', 1, 10000000],
] as const)('preserves the production WebStartLayout.%s range', (field, min, max) => {
  expect(deriveAnyOfRange(odt.$defs.WebStartLayout.properties[field]))
    .toEqual({ unsetValue: 0, min, max });
});
