// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { parseMuDataPath } from './rv-mu-data-path';
import type { MUDataDocumentStore } from './rv-mu-data-doc-store';
import { getMUDataAccess, muDataStationsActive, type MUDataAccessHandle } from './rv-mu-data-access';
import type { MUDataJson, MUDataPath } from './rv-mu-data-doc-types';
import type { MUDataDocumentChangeListener } from './rv-mu-data-doc-store';
import { MU_DATA_TYPE_MISMATCH, MU_DATA_UNKNOWN_FIELD, type MUDataType, type MUDataValue } from './rv-mu-data-types';
export type { MUDataDocumentChangeListener } from './rv-mu-data-doc-store';

/** Open seam: importing script/command access never loads the feature body. */
export interface MUDataDocumentAccessHandle {
  readonly active: boolean;
  readonly documentsActive?: boolean;
  readonly store: Pick<MUDataDocumentStore, 'identity' | 'identityTracked' | 'isLive' | 'get' | 'set' | 'setField' | 'fields' | 'has' | 'delete' | 'find' | 'declareField' | 'releaseDeclarations' | 'onDocumentChange' | 'onMembershipChange'>;
}

declare module '../sdk/rv-script-hook' {
  interface ScriptMuRef { readonly generation?: number }
}

export function getMUDataDocumentAccess(viewer: { getPlugin(id: string): unknown }): MUDataDocumentAccessHandle | null {
  return getMUDataAccess(viewer) as MUDataDocumentAccessHandle | null;
}

/** The feature's store supplies the script adapter without an eager implementation import. */
export type MUDataScriptStore = MUDataDocumentAccessHandle['store'] & {
  script(handle: MUDataAccessHandle, op: string, args: unknown[], writer: string): unknown;
};

export function dispatchMUDataScript(legacyHandle: MUDataAccessHandle, op: string, args: unknown[], writer: string): unknown {
  if (op === 'mu.data.input') return MU_DATA_INPUT_SOURCE;
  const handle = legacyHandle as MUDataDocumentAccessHandle;
  const id = Number(args[0]), path = Array.isArray(args[1]) ? args[1] as MUDataPath : String(args[1]);
  const generation = args[3] == null ? undefined : args[3] as number;
  switch (op) {
    case 'mu.data.get': return readMUData(handle, id, path, generation);
    case 'mu.data.set': return writeMUData(handle, id, path, args[2], writer, generation);
    case 'mu.data.has': return hasMUData(handle, id, path, generation);
    case 'mu.data.delete': return deleteMUData(handle, id, path, writer, generation);
    case 'mu.data.legacy.get': {
      const value = handle.store.get(id, path, generation);
      if (value === undefined && !handle.store.fields(id).some(f => f.Name === path)) {
        throw new Error(`${MU_DATA_UNKNOWN_FIELD}: MU ${id}, field "${path}"`);
      }
      return value;
    }
    case 'mu.data.legacy.set': {
      if (handle.store.setField(id, String(path), args[2], writer, generation)) return;
      throw new Error(`${handle.store.fields(id).some(f => f.Name === path) ? MU_DATA_TYPE_MISMATCH : MU_DATA_UNKNOWN_FIELD}: MU ${id}, field "${path}"`);
    }
    default: throw new Error(`Unknown MU data operation: ${op}`);
  }
}

/** A declared unset field reads undefined; an undeclared field still throws. */
export function readMUData(handle: MUDataDocumentAccessHandle | null, id: number, field: string, generation?: number): MUDataValue | undefined;
export function readMUData(handle: MUDataDocumentAccessHandle | null, id: number, path: string | MUDataPath, generation?: number): MUDataJson | undefined;
export function readMUData(handle: MUDataDocumentAccessHandle | null, id: number, field: string | MUDataPath, generation?: number): MUDataJson | undefined {
  if (!handle) throw new Error('MU data feature is unavailable');
  const value = handle.store.get(id, field, generation);
  if (value === undefined && typeof field === 'string' && !/[.\[\]]/.test(field) && !handle.store.fields(id).some(f => f.Name === field)) {
    throw new Error(`${MU_DATA_UNKNOWN_FIELD}: MU ${id}, field "${field}"`);
  }
  return value;
}

export function writeMUData(handle: MUDataDocumentAccessHandle | null, id: number, field: string | MUDataPath, value: unknown, writer: string, generation?: number): void {
  if (!handle || !muDataStationsActive(handle)) {
    throw new Error('MU data writes require active continuous simulation with local ownership');
  }
  // The store owns validation and Problems, including deduplication and retirement.
  if (handle.store.set(id, field, value, writer, generation)) return;
  const parsed = typeof field === 'string' ? parseMuDataPath(field) : { ok: true as const, segments: field };
  const name = parsed.ok && parsed.segments.length === 1 ? parsed.segments[0] : undefined;
  const code = handle.store.fields(id).some(f => f.Name === field || f.Name === name) ? MU_DATA_TYPE_MISMATCH : MU_DATA_UNKNOWN_FIELD;
  throw new Error(`${code}: MU ${id}, field "${field}"`);
}

export function declareMUDataField(handle: MUDataDocumentAccessHandle | null, name: string, type: MUDataType, defaultValue: MUDataValue | null | undefined, origin: string): boolean {
  if (!handle) throw new Error('MU data feature is unavailable');
  return handle.store.declareField(name, type, defaultValue, origin);
}

/** Owners release their declarations on model clear and deactivation, never on reset. */
export function releaseMUDataDeclarations(handle: MUDataDocumentAccessHandle | null, origin: string): void {
  handle?.store.releaseDeclarations(origin);
}

export function subscribeMUDataChanges(handle: MUDataDocumentAccessHandle | null, callback: MUDataDocumentChangeListener): () => void {
  if (!handle) throw new Error('MU data feature is unavailable');
  return handle.store.onDocumentChange(callback);
}

export function hasMUData(handle: MUDataDocumentAccessHandle | null, id: number, path: string | MUDataPath, generation?: number): boolean {
  if (!handle) throw new Error('MU data feature is unavailable');
  return handle.store.has(id, path, generation);
}

export function deleteMUData(handle: MUDataDocumentAccessHandle | null, id: number, path: string | MUDataPath, writer: string, generation?: number): boolean {
  if (!handle || !muDataStationsActive(handle)) {
    throw new Error('MU data writes require active continuous simulation with local ownership');
  }
  return handle.store.delete(id, path, writer, generation);
}

export function findMUData(handle: MUDataDocumentAccessHandle | null, path: string | MUDataPath, equals?: MUDataValue | null, limit = 100, generation?: number) {
  if (!handle) throw new Error('MU data feature is unavailable');
  return handle.store.find(path, equals, limit, generation);
}

// Validate before QuickJS dump can turn non-JSON values into JSON lookalikes.
const MU_DATA_INPUT_SOURCE = String.raw`(function muDataInput(value, stack) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (typeof value !== 'object') throw new Error('mu-data-value: Only JSON values are supported');
    stack = stack || [];
    if (stack.length > 8 || stack.indexOf(value) >= 0) throw new Error('mu-data-value: Invalid JSON depth or cycle');
    var list = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (!list && proto !== Object.prototype && proto !== null) throw new Error('mu-data-value: Expected a plain JSON object');
    var keys = Reflect.ownKeys(value);
    if (list && keys.length !== value.length + 1) throw new Error('mu-data-value: Expected a dense JSON list');
    stack.push(value);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (list && key === 'length') continue;
      var d = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !d.enumerable || !('value' in d)) throw new Error('mu-data-value: Expected JSON data properties');
      if (list && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) throw new Error('mu-data-value: Invalid list property');
      muDataInput(d.value, stack);
    }
    stack.pop();
  })`;
