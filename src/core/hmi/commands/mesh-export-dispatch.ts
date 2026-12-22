// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { CommandError, type CommandImpl } from '../rv-command-registry';
import type { RVViewer } from '../../rv-viewer';
import type { MeshExportArgs } from './mesh-export-commands';

const implementations = new WeakMap<RVViewer, CommandImpl<MeshExportArgs>>();
export function installMeshExportImplementation(viewer: RVViewer, impl: CommandImpl<MeshExportArgs>): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}

export const meshExportDispatch: CommandImpl<MeshExportArgs> = {
  enabled: () => true,
  forContext: async ctx => {
    if (!ctx.viewer.features.isDeclared('mesh-export')) return null;
    const current = () => !ctx.signal?.aborted && (ctx.isCurrent?.() ?? true);
    if (!current()) throw new CommandError('Mesh export cancelled.', undefined, 'stale');
    await ctx.viewer.features.ensure('mesh-export', 'command:export.mesh', current);
    if (!current()) throw new CommandError('Mesh export cancelled.', undefined, 'stale');
    const impl = ctx.viewer.features.isActive('mesh-export') ? implementations.get(ctx.viewer) : undefined;
    if (!impl) throw new CommandError('Mesh export is unavailable in this build.', undefined, 'unavailable');
    return impl;
  },
  run: () => { throw new CommandError('Mesh export is unavailable in this build.', undefined, 'unavailable'); },
};
