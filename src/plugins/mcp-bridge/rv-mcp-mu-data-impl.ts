// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandContext, CommandImpl } from '../../core/hmi/rv-command-registry';
import { ensureFeatureIfDeclared } from '../../core/rv-feature-loader';
import { getMUDataDocumentAccess as getMUDataAccess, findMUData, readMUData, writeMUData, type MUDataDocumentAccessHandle } from '../../core/engine/rv-mu-data-doc-access';
import { parseMuDataPath } from '../../core/engine/rv-mu-data-path';
import { writeMUData as writeLegacyMUData, type MUDataAccessHandle } from '../../core/engine/rv-mu-data-access';
import type { MUDataValue } from '../../core/engine/rv-mu-data-types';

interface PathArgs { path?: string; field?: string }
interface TargetArgs extends PathArgs { muId: number; generation?: number }
interface SetArgs extends TargetArgs { valueJson: string }
interface FindArgs extends PathArgs { equalsJson?: string; limit?: number; generation?: number }

const pathOf = (args: PathArgs) => args.path ?? args.field;

/** Legacy field echoes the input text only for a single parsed segment. */
function legacyField(path: string): { field?: string } {
  const parsed = parseMuDataPath(path);
  return parsed.ok && parsed.segments.length === 1 ? { field: path } : {};
}

function pathReason(args: PathArgs, required = false): string | null {
  for (const key of ['path', 'field'] as const) {
    if (args[key] !== undefined && typeof args[key] !== 'string') return `${key} must be a path string`;
  }
  const path = pathOf(args);
  if (path === undefined) return required ? 'path is required (field is an alias)' : null;
  const parsed = parseMuDataPath(path);
  return parsed.ok ? null : `${parsed.code}: ${parsed.reason} at column ${parsed.position}`;
}

function targetReason(args: TargetArgs): string | null {
  if (!args || !Number.isInteger(args.muId) || args.muId < 0) return 'muId must be a nonnegative engine MU ID';
  if (args.generation !== undefined && (!Number.isSafeInteger(args.generation) || args.generation < 0)) return 'generation must be a nonnegative integer';
  return pathReason(args);
}

function identity(handle: MUDataDocumentAccessHandle | null, args: TargetArgs) {
  const ref = handle?.store.identity(args.muId, args.generation);
  return { muId: args.muId, ...(handle?.store.identityTracked ? ref : {}) };
}

async function access(ctx: CommandContext, command: string): Promise<MUDataDocumentAccessHandle | null> {
  await ensureFeatureIfDeclared(ctx.viewer, 'mu-data', `command:${command}`);
  return getMUDataAccess(ctx.viewer);
}

export const read: CommandImpl<TargetArgs, unknown> = {
  enabled: (_ctx, args) => { const reason = targetReason(args); return reason ? { reason } : true; },
  run: async (ctx, args) => {
    const handle = await access(ctx, 'mu.data');
    const ref = identity(handle, args);
    const path = pathOf(args);
    // JSON has no undefined: expose declared unset values as null at the MCP boundary.
    if (path !== undefined) return { ...ref, path, value: readMUData(handle, args.muId, path, args.generation) ?? null, ...legacyField(path) };
    if (!handle) throw new Error('MU data feature is unavailable');
    return { ...ref, data: readMUData(handle, args.muId, '', args.generation) ?? null,
      fields: handle.store.fields(args.muId).map(field => ({
        name: field.Name, type: field.Type, value: handle.store.get(args.muId, field.Name) ?? null,
      })) };
  },
};

export const set: CommandImpl<SetArgs, unknown> = {
  enabled: (_ctx, args) => {
    const reason = targetReason(args) ?? pathReason(args, true);
    if (reason) return { reason };
    if (typeof args.valueJson !== 'string') return { reason: 'valueJson must encode a JSON value' };
    try { JSON.parse(args.valueJson); } catch { return { reason: 'valueJson must be valid JSON' }; }
    return true;
  },
  run: async (ctx, args) => {
    const handle = await access(ctx, 'mu.data.set');
    const ref = identity(handle, args);
    const path = pathOf(args)!;
    // Only the original single-field entry retains declaration-only validation.
    if (args.path === undefined && args.field !== undefined && !/[.\[\]]/.test(args.field)) {
      writeLegacyMUData(handle as MUDataAccessHandle | null, args.muId, path, JSON.parse(args.valueJson), 'mcp:mu.data.set', args.generation);
    } else writeMUData(handle, args.muId, path, JSON.parse(args.valueJson), 'mcp:mu.data.set', args.generation);
    return { ...ref, path, ok: true, ...legacyField(path), value: readMUData(handle, args.muId, path, args.generation) ?? null };
  },
};

export const find: CommandImpl<FindArgs, unknown> = {
  enabled: (_ctx, args) => {
    const reason = args ? pathReason(args, true) : 'path is required';
    if (reason) return { reason };
    if (args.generation !== undefined && (!Number.isSafeInteger(args.generation) || args.generation < 0)) return { reason: 'generation must be a nonnegative integer' };
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 1000)) {
      return { reason: 'limit must be an integer between 1 and 1000' };
    }
    if (args.equalsJson !== undefined) {
      if (typeof args.equalsJson !== 'string') return { reason: 'equalsJson must encode a JSON scalar' };
      try {
        const value: unknown = JSON.parse(args.equalsJson);
        if (value !== null && !['boolean', 'number', 'string'].includes(typeof value)) return { reason: 'equalsJson supports scalar equality only' };
        if (typeof value === 'number' && !Number.isFinite(value)) return { reason: 'equalsJson must encode a finite number' };
      } catch { return { reason: 'equalsJson must be valid JSON' }; }
    }
    return true;
  },
  run: async (ctx, args) => findMUData(await access(ctx, 'mu.data.find'), pathOf(args)!,
    args.equalsJson === undefined ? undefined : JSON.parse(args.equalsJson) as MUDataValue | null, args.limit ?? 100, args.generation),
};
