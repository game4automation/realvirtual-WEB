// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { CommandError, type CommandImpl } from './rv-command-registry';
import type { FmuAttachArgs } from './fmu-attach-command-descriptors';
import { getProjectStore } from '../project/project-store';
import { readProjectFile } from '../project/read-project-file';
import { attachFmu, checkFmuAttachable } from '../ops/rv-fmu-ops';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { sameDocument, ERR_DOCUMENT_CHANGED } from '../editor/rv-editor-guard-core';

export function projectFmuPath(path: unknown): string | null {
  if (typeof path !== 'string') return null;
  const normalized = path.trim().replace(/\\/g, '/');
  return normalized && !normalized.startsWith('/') && !normalized.includes(':')
    && !normalized.split('/').some(s => !s || s === '.' || s === '..') && /\.fmu$/i.test(normalized) ? normalized : null;
}

export const fmuAttach: CommandImpl<FmuAttachArgs, { componentType: string }> = {
  resolveArgs: (_ctx, a) => ({ path: typeof a?.path === 'string' ? a.path.trim() : a?.path, relPath: projectFmuPath(a.relPath) ?? a.relPath }),
  enabled(ctx, a) {
    if (!ctx.doc || !ctx.handle) return { reason: 'Open an editor document before attaching an FMU' };
    if (typeof a?.path !== 'string' || !ctx.viewer.registry?.getNode(a.path)) return { reason: 'path must name a node in the open document', kind: 'invalid-args' };
    if (!projectFmuPath(a.relPath)) return { reason: 'relPath must name an .fmu file inside the open project', kind: 'invalid-args' };
    if (!getProjectStore().getBackend()) return { reason: 'No project is open (open one in Projects)' };
    return true;
  },
  async run(ctx, a) {
    const backend = getProjectStore().getBackend();
    const doc = ctx.doc!;
    const node = ctx.viewer.registry!.getNode(a.path);
    const current = () => ctx.isCurrent?.() !== false && !!ctx.handle && sameDocument(ctx.handle)
      && getActiveAssetContext()?.doc === doc && getProjectStore().getBackend() === backend
      && ctx.viewer.registry?.getNode(a.path) === node;
    const check = () => { if (!current()) throw new CommandError(ERR_DOCUMENT_CHANGED, undefined, 'stale'); };
    check();
    const file = await readProjectFile(projectFmuPath(a.relPath)!, backend!);
    check();
    if ('error' in file) throw new CommandError(file.error, undefined, 'refused');
    const { readModelDescription, sha256OfPackage } = await import('../engine/rv-fmu-model-description');
    check();
    const bytes = new Uint8Array(file.bytes);
    const [description, sha256] = await Promise.all([readModelDescription(bytes), sha256OfPackage(bytes)]);
    check();
    const pkg = { fileName: file.name, bytes, description, sha256 };
    checkFmuAttachable(pkg); // FMI 2.0 CS + win64, before ANY document operation.
    const componentType = await attachFmu(doc, a.path, pkg, check);
    check();
    return { componentType };
  },
};
