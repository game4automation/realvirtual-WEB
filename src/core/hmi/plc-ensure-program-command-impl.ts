// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { CommandError, type CommandImpl } from './rv-command-registry';
import type { PlcEnsureProgramArgs, PlcEnsureProgramResult } from './plc-ensure-program-command-descriptors';
import { requireDocument, isGuardError, sameDocument, ERR_DOCUMENT_CHANGED } from '../editor/rv-editor-guard-core';
import { getProjectStore } from '../project/project-store';
import { getSceneStore } from './scene/scene-store-ref';
import { getActiveAssetContext } from '../editor/active-asset-store';

type EnsureImpl = CommandImpl<PlcEnsureProgramArgs, PlcEnsureProgramResult>;
const implementations = new WeakMap<object, EnsureImpl>();
export const PLC_ENSURE_PROGRAM_UNAVAILABLE = 'unavailable: Creating a PLC program needs the commercial virtual PLC';

export function registerPlcEnsureProgramImpl(viewer: object, impl: EnsureImpl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}

export const plcEnsureProgram: EnsureImpl = {
  resolveArgs: (_ctx, a) => ({ code: a?.code, name: typeof a?.name === 'string' ? a.name.trim() || 'Main' : a?.name ?? 'Main' }),
  enabled(ctx, a) {
    if (typeof a?.code !== 'string') return { reason: 'code must be a string', kind: 'invalid-args' };
    if (a.name !== undefined && typeof a.name !== 'string') return { reason: 'name must be a string', kind: 'invalid-args' };
    if (!ctx.viewer.features?.isDeclared('plc')) return { reason: PLC_ENSURE_PROGRAM_UNAVAILABLE };
    const handle = requireDocument(ctx.viewer);
    if (isGuardError(handle)) return { reason: handle.error };
    return implementations.get(ctx.viewer)?.enabled(ctx, a) ?? true;
  },
  refusalResult(_ctx, _a, reason) {
    return reason === PLC_ENSURE_PROGRAM_UNAVAILABLE ? { ok: false, kind: 'unavailable', reason } : undefined;
  },
  async run(ctx, a) {
    // authoring has no registry handle in the scene projection: bind its writer BEFORE activation.
    const backend = getProjectStore().getBackend();
    const scene = getSceneStore();
    const sceneId = scene?.openDocumentId;
    const handle = requireDocument(ctx.viewer);
    if (isGuardError(handle)) throw new CommandError(handle.error, undefined, 'disabled');
    if (!ctx.viewer.features?.isDeclared('plc')) throw new CommandError(PLC_ENSURE_PROGRAM_UNAVAILABLE, undefined, 'unavailable');
    const current = () => ctx.isCurrent?.() !== false && sameDocument(handle) && getActiveAssetContext()?.doc === handle.doc
      && getProjectStore().getBackend() === backend && getSceneStore() === scene && scene?.openDocumentId === sceneId;
    await ctx.viewer.features.ensure('plc', 'command:plc.ensureProgram');
    if (!current()) throw new CommandError(ERR_DOCUMENT_CHANGED, undefined, 'stale');
    const impl = implementations.get(ctx.viewer);
    if (!impl) throw new CommandError(PLC_ENSURE_PROGRAM_UNAVAILABLE, undefined, 'unavailable');
    const allowed = impl.enabled(ctx, a);
    if (allowed !== true) throw new CommandError(allowed.reason, undefined, allowed.kind ?? 'disabled');
    return impl.run({ ...ctx, isCurrent: current }, a);
  },
};
