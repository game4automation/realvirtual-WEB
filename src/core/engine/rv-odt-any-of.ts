// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface OdtAnyOfProperty {
  anyOf?: { const?: unknown; minimum?: number; maximum?: number; [key: string]: unknown }[];
  minimum?: number;
  maximum?: number;
  type?: string | string[];
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  enum?: readonly unknown[];
}

/** Preserve the real range and the explicitly allowed numeric sentinel. */
export function deriveAnyOfRange(property: OdtAnyOfProperty):
  { unsetValue: number; min: number; max: number | undefined } | undefined {
  const branches = property.anyOf;
  if (!branches || branches.length !== 2) return undefined;
  const sentinel = branches.find(branch => typeof branch.const === 'number'
    && Object.keys(branch).every(key => key === 'const'));
  const range = branches.find(branch => typeof branch.minimum === 'number'
    && Object.keys(branch).every(key => key === 'minimum' || key === 'maximum' || key === 'type')
    && (branch.type === undefined || branch.type === 'number' || branch.type === 'integer'));
  if (!sentinel || !range) return undefined;
  const unsetValue = sentinel.const as number;
  if (!Number.isFinite(unsetValue)
    || (property.type !== undefined && property.type !== 'number' && property.type !== 'integer')
    || (property.type === 'integer' && !Number.isInteger(unsetValue))
    || (range.type === 'integer' && property.type !== 'integer')
    || property.exclusiveMinimum !== undefined
    || property.exclusiveMaximum !== undefined
    || property.enum !== undefined
    || property.multipleOf !== undefined
    || (property.minimum !== undefined && unsetValue < property.minimum)
    || (property.maximum !== undefined && unsetValue > property.maximum)) return undefined;
  const min = Math.max(range.minimum!, property.minimum ?? -Infinity);
  const max = range.maximum === undefined ? property.maximum
    : Math.min(range.maximum, property.maximum ?? Infinity);
  if (max !== undefined && min > max) return undefined;
  return { unsetValue, min, max };
}
