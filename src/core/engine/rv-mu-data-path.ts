// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  canonicalMuDataText, isForbiddenMuDataKey, isWellFormedMuDataText,
  MU_DATA_MAX_BYTES, MU_DATA_MAX_LIST_LENGTH, MU_DATA_MAX_PATH_DEPTH,
  type MUDataFailure, type MUDataJson, type MUDataPath, type MUDataPathSegment,
} from './rv-mu-data-doc-types';

export type MuDataPathResult = { ok: true; segments: MUDataPath } | (MUDataFailure & { position: number });
export type MuDataPathWriteResult = { ok: true; value: MUDataJson; changedPath: MUDataPath; byteDelta: number } | MUDataFailure;
type UpdatedValue = { ok: true; value: MUDataJson; byteDelta: number } | MUDataFailure;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/;
const PATH_CACHE_SIZE = 128;
const pathCache = new Map<string, MuDataPathResult>();

/** Positions are zero-based UTF-16 offsets; frozen results and segments can be shared. */
export function parseMuDataPath(text: string): MuDataPathResult {
  const cached = pathCache.get(text);
  if (cached) return cached;
  function remember(result: MuDataPathResult): MuDataPathResult {
    if (pathCache.size === PATH_CACHE_SIZE) pathCache.delete(pathCache.keys().next().value!);
    pathCache.set(text, Object.freeze(result));
    return result;
  }
  function fail(position: number, reason: string): MuDataPathResult {
    return remember({ ok: false, code: 'mu-data-path', position, reason });
  }
  const segments: MUDataPathSegment[] = [];
  let pos = 0;
  while (pos < text.length) {
    const start = pos;
    let segment: MUDataPathSegment;
    if (text[pos] === '[') {
      pos++;
      if (text[pos] === '"') {
        const quote = pos++;
        while (pos < text.length && text[pos] !== '"') {
          if (text[pos] === '\\') {
            pos++;
            const escape = text[pos];
            if (escape === 'u') {
              for (let i = 0; i < 4; i++) {
                pos++;
                if (!/[0-9a-fA-F]/.test(text[pos] ?? '')) return fail(pos, 'Expected four hexadecimal Unicode digits.');
              }
            } else if (!escape || !'"\\/bfnrt'.includes(escape)) return fail(pos, 'Invalid JSON string escape.');
          } else if (text.charCodeAt(pos) < 0x20) return fail(pos, 'Unescaped control character in key.');
          pos++;
        }
        if (pos === text.length) return fail(pos, 'Unterminated quoted key.');
        segment = JSON.parse(text.slice(quote, ++pos)) as string;
      } else {
        const digits = pos;
        while (pos < text.length && /[0-9]/.test(text[pos])) pos++;
        if (digits === pos) return fail(pos, 'Expected a nonnegative index or a JSON quoted key.');
        segment = Number(text.slice(digits, pos));
        if (!Number.isSafeInteger(segment)) return fail(digits, 'Index must be a safe integer.');
      }
      if (text[pos] !== ']') return fail(pos, 'Expected closing bracket.');
      pos++;
    } else {
      if (!/[A-Za-z_]/.test(text[pos])) return fail(pos, 'Expected an identifier or bracket segment.');
      const ident = pos++;
      while (pos < text.length && /[A-Za-z0-9_]/.test(text[pos])) pos++;
      segment = text.slice(ident, pos);
    }
    if (typeof segment === 'string' && (isForbiddenMuDataKey(segment) || !isWellFormedMuDataText(segment))) {
      return fail(start, 'Prototype keys and malformed Unicode keys are forbidden.');
    }
    if (segments.length === MU_DATA_MAX_PATH_DEPTH) return fail(start, 'Maximum path depth is 8.');
    segments.push(segment);
    if (pos === text.length) break;
    if (text[pos] === '[') continue;
    if (text[pos] !== '.') return fail(pos, 'Expected a dot or bracket segment.');
    pos++;
    if (pos === text.length || !/[A-Za-z_]/.test(text[pos])) return fail(pos, 'Expected an identifier after dot.');
  }
  return remember({ ok: true, segments: Object.freeze(segments) });
}

function validPath(path: MUDataPath): boolean {
  if (path.length > MU_DATA_MAX_PATH_DEPTH) return false;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    if (typeof segment === 'number') {
      if (!Number.isSafeInteger(segment) || segment < 0) return false;
    } else if (typeof segment !== 'string' || isForbiddenMuDataKey(segment) || !isWellFormedMuDataText(segment)) return false;
  }
  return true;
}

/** Invalid programmatic paths throw; parsed paths always format successfully. */
export function formatMuDataPath(segments: MUDataPath): string {
  if (!validPath(segments)) throw new TypeError('Invalid MU data path segments.');
  let text = '';
  for (const segment of segments) {
    if (typeof segment === 'number') text += `[${segment}]`;
    else text += IDENT.test(segment) ? `${text ? '.' : ''}${segment}` : `[${JSON.stringify(segment)}]`;
  }
  return text;
}

function owns(value: MUDataJson, segment: MUDataPathSegment): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (typeof segment === 'number') return Array.isArray(value) && segment < value.length && Object.hasOwn(value, segment);
  return !Array.isArray(value) && Object.hasOwn(value, segment);
}

/** Returns a borrowed subtree, or undefined for an invalid/missing path. No read-path allocations. */
export function getAtPath(value: MUDataJson, path: MUDataPath): MUDataJson | undefined {
  if (!validPath(path)) return undefined;
  let current = value;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    if (!owns(current, segment)) return undefined;
    current = (current as Record<string | number, MUDataJson>)[segment];
  }
  return current;
}

export function hasAtPath(value: MUDataJson, path: MUDataPath): boolean {
  return getAtPath(value, path) !== undefined;
}

function pathFailure(reason: string): MUDataFailure {
  return { ok: false, code: 'mu-data-path', reason };
}

/** Copy only the ancestor chain. Missing nodes follow the next segment's container type. */
export function setAtPath(value: MUDataJson, path: MUDataPath, replacement: unknown, currentBytes?: number): MuDataPathWriteResult {
  if (!validPath(path)) return pathFailure('Invalid MU data path segments.');
  const encoded = canonicalMuDataText(replacement, path.length);
  if (!encoded.ok) return encoded;
  const replacementBytes = encoded.bytes;
  const normalized = JSON.parse(encoded.text) as MUDataJson;
  function set(current: MUDataJson, depth: number): UpdatedValue {
    if (depth === path.length) return { ok: true, value: normalized, byteDelta: replacementBytes - jsonBytes(current) };
    const segment = path[depth];
    const list = typeof segment === 'number';
    if (current === null || typeof current !== 'object' || Array.isArray(current) !== list) {
      return pathFailure('Path container type conflicts with the existing value.');
    }
    if (typeof segment === 'number' && segment > (current as MUDataJson[]).length) {
      return pathFailure('List indices may only replace an element or append without gaps.');
    }
    if (typeof segment === 'number' && segment >= MU_DATA_MAX_LIST_LENGTH) {
      return { ok: false, code: 'mu-data-limit', reason: 'Maximum list length is 256.' };
    }
    const present = owns(current, segment);
    const child = present
      ? (current as Record<string | number, MUDataJson>)[segment]
      : typeof path[depth + 1] === 'number' ? [] : {};
    const updated = set(child, depth + 1);
    if (!updated.ok) return updated;
    const byteDelta = updated.byteDelta + (present ? 0 : 2
      + (Object.keys(current).length > 0 ? 1 : 0)
      + (list ? 0 : jsonBytes(segment as string) + 1));
    if (Array.isArray(current)) {
      const copy = current.slice();
      copy[segment as number] = updated.value;
      return { ok: true, value: copy, byteDelta };
    }
    return { ok: true, value: sortedObject(current as Record<string, MUDataJson>, segment as string, updated.value), byteDelta };
  }
  const result = set(value, 0);
  if (!result.ok) return result;
  if ((currentBytes ?? jsonBytes(value)) + result.byteDelta > MU_DATA_MAX_BYTES) {
    return { ok: false, code: 'mu-data-limit', reason: 'Maximum canonical JSON size is 4096 UTF-8 bytes.' };
  }
  return { ...result, changedPath: path };
}

/** Count trusted subtrees only; never build the surrounding document's JSON text. */
function jsonBytes(value: MUDataJson): number {
  if (value === null || typeof value !== 'object') return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const list = Array.isArray(value);
  const keys = Object.keys(value);
  let bytes = 2 + Math.max(0, keys.length - 1);
  for (const key of keys) bytes += (list ? 0 : jsonBytes(key) + 1) + jsonBytes((value as Record<string, MUDataJson>)[key]);
  return bytes;
}

function sortedObject(source: Record<string, MUDataJson>, key: string, value: MUDataJson): MUDataJson {
  const copy: Record<string, MUDataJson> = {};
  for (const name of [...new Set([...Object.keys(source), key])].sort()) {
    Object.defineProperty(copy, name, { value: name === key ? value : source[name], enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

/** List deletion shifts siblings; observers must therefore invalidate the parent list. */
export function deleteAtPath(value: MUDataJson, path: MUDataPath): MuDataPathWriteResult {
  if (!validPath(path) || path.length === 0) return pathFailure('Deletion needs a valid nonempty path.');
  if (!hasAtPath(value, path)) return pathFailure('The path to delete does not exist.');
  let byteDelta = 0;
  function remove(current: MUDataJson, depth: number): MUDataJson {
    const segment = path[depth];
    if (depth === path.length - 1) {
      byteDelta = -jsonBytes((current as Record<string | number, MUDataJson>)[segment])
        - (Object.keys(current as object).length > 1 ? 1 : 0)
        - (Array.isArray(current) ? 0 : jsonBytes(segment as string) + 1);
    }
    if (Array.isArray(current)) {
      const copy = current.slice();
      if (depth === path.length - 1) copy.splice(segment as number, 1);
      else copy[segment as number] = remove(copy[segment as number], depth + 1);
      return copy;
    }
    const copy = { ...(current as Record<string, MUDataJson>) };
    if (depth === path.length - 1) delete copy[segment as string];
    else copy[segment as string] = remove(copy[segment as string], depth + 1);
    return copy;
  }
  const updated = remove(value, 0);
  return { ok: true, value: updated, byteDelta, changedPath: typeof path[path.length - 1] === 'number' ? path.slice(0, -1) : path };
}
