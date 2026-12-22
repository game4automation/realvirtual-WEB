// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { MU_DATA_MAX_TEXT_LENGTH } from './rv-mu-data-types';
import type { MUDataConfig } from './rv-mu-data-types';

/** Optional properties preserve templates authored before the JSON document model. */
export interface MUDataDocumentConfig extends MUDataConfig {
  Data?: string;
  LabelPaths?: string[];
}

export const MU_DATA_MAX_BYTES = 4096;
/** The store reports this aggregate budget as a warning, not a rejected write. */
export const MU_DATA_TOTAL_MAX_BYTES = 12 * 1024 * 1024;
export const MU_DATA_MAX_PATH_DEPTH = 8;
export const MU_DATA_MAX_LIST_LENGTH = 256;
export const MU_DATA_LIMITS = {
  bytes: MU_DATA_MAX_BYTES,
  totalBytes: MU_DATA_TOTAL_MAX_BYTES,
  depth: MU_DATA_MAX_PATH_DEPTH,
  listLength: MU_DATA_MAX_LIST_LENGTH,
  textLength: MU_DATA_MAX_TEXT_LENGTH,
  labelPaths: 6,
} as const;

export type MUDataJson = null | boolean | number | string | MUDataJson[] | { [key: string]: MUDataJson };
export type MUDataPathSegment = string | number;
export type MUDataPath = readonly MUDataPathSegment[];
export type MUDataWriteErrorCode = 'mu-data-limit' | 'mu-data-path' | 'mu-data-value';
export interface MUDataFailure {
  ok: false;
  code: MUDataWriteErrorCode;
  reason: string;
}
export type MUDataCanonicalTextResult = { ok: true; text: string; bytes: number } | MUDataFailure;

export function isForbiddenMuDataKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** Reject lone UTF-16 surrogates rather than silently replacing them during UTF-8 encoding. */
export function isWellFormedMuDataText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** Root depth is zero. Failures contain no partial text; no toJSON or getter is invoked. */
export function canonicalMuDataText(value: unknown, depth = 0): MUDataCanonicalTextResult {
  if (!Number.isInteger(depth) || depth < 0) {
    return { ok: false, code: 'mu-data-path', reason: 'JSON starting depth must be a nonnegative integer.' };
  }
  const ancestors = new Set<object>();
  let failure: MUDataFailure | undefined;
  function reject(code: MUDataWriteErrorCode, reason: string): undefined {
    failure = { ok: false, code, reason };
    return undefined;
  }
  function encode(item: unknown, depth: number): string | undefined {
    if (depth > MU_DATA_MAX_PATH_DEPTH) return reject('mu-data-limit', 'Maximum JSON depth is 8.');
    if (item === null) return 'null';
    if (typeof item === 'boolean') return item ? 'true' : 'false';
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || (Number.isInteger(item) && Math.abs(item) > 2 ** 53)) {
        return reject('mu-data-value', 'Numbers must be finite; integers must lie between -2^53 and 2^53.');
      }
      return JSON.stringify(item);
    }
    if (typeof item === 'string') {
      if (!isWellFormedMuDataText(item)) return reject('mu-data-value', 'Text must contain well-formed Unicode.');
      if (item.length > MU_DATA_MAX_TEXT_LENGTH) return reject('mu-data-limit', 'Maximum text length is 256.');
      return JSON.stringify(item);
    }
    if (typeof item !== 'object') return reject('mu-data-value', 'Only JSON values are supported.');
    if (ancestors.has(item)) return reject('mu-data-value', 'Cyclic JSON values are not supported.');
    const list = Array.isArray(item);
    if (!list && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
      return reject('mu-data-value', 'Only plain JSON objects are supported.');
    }
    if (list && item.length > MU_DATA_MAX_LIST_LENGTH) return reject('mu-data-limit', 'Maximum list length is 256.');
    const keys = Reflect.ownKeys(item);
    if (keys.some(key => typeof key !== 'string') || (list && keys.length !== item.length + 1)) {
      return reject('mu-data-value', 'JSON values cannot contain symbols, sparse lists or extra list properties.');
    }
    ancestors.add(item);
    const parts: string[] = [];
    const names = list ? Array.from({ length: item.length }, (_, i) => String(i)) : (keys as string[]).sort();
    for (const key of names) {
      if (isForbiddenMuDataKey(key)) return reject('mu-data-path', 'Prototype keys are forbidden.');
      if (!isWellFormedMuDataText(key)) return reject('mu-data-value', 'Keys must contain well-formed Unicode.');
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        return reject('mu-data-value', 'JSON properties must be enumerable data properties; lists must be dense.');
      }
      const text = encode(descriptor.value, depth + 1);
      if (text === undefined) return undefined;
      parts.push(list ? text : `${JSON.stringify(key)}:${text}`);
    }
    ancestors.delete(item);
    return list ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
  }
  const text = encode(value, depth);
  if (text === undefined) return failure!;
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > MU_DATA_MAX_BYTES) return { ok: false, code: 'mu-data-limit', reason: 'Maximum canonical JSON size is 4096 UTF-8 bytes.' };
  return { ok: true, text, bytes };
}

