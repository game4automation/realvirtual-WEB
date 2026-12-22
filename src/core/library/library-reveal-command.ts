// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// library.reveal body (plan-2321). Loaded lazily by library-commands so it stays out of the eager graph.
import { CommandError, type CommandImpl } from '../hmi/rv-command-registry';
import type { getProjectStore } from '../project/project-store';
import { isLibraryProjectListed, isOfferedAppWideLibrary, projectNotAttached } from './project-library-attach';
import { getLibraryProjectLoader } from './library-project-loader';
import { requestLibraryReveal } from './library-reveal-store';
import { ensureLibrarySource } from './library-source-registry';
import { LIBRARY_PROJECTS_PROVIDER_ID } from './library-origin';
const canReveal = (project: Parameters<typeof isLibraryProjectListed>[0], id: string) => isLibraryProjectListed(project, id) || isOfferedAppWideLibrary(id);
export interface LibraryRevealArgs { projectId: string; documentId?: string }
export function createRevealImpl(env: { openProject: () => ReturnType<ReturnType<typeof getProjectStore>['getProject']>; store: () => { getBackend: () => unknown; subscribe?: (cb: () => void) => () => void } }): CommandImpl<LibraryRevealArgs, unknown> {
  const openProject = env.openProject;
  return {
  enabled: (ctx, args) => {
    if (!ctx.viewer?.getPlugin?.('layout-planner')) return { reason: 'Planner not available.' };
    if (!args || typeof args.projectId !== 'string' || !canReveal(openProject(), args.projectId)) {
      return { reason: projectNotAttached(args?.projectId ?? '') };
    }
    if (args.documentId !== undefined && typeof args.documentId !== 'string') return { reason: 'documentId must be a string.' };
    return true;
  },
  run: async (ctx, args) => {
    const project = openProject();
    const store = env.store();
    const backend = store.getBackend();
    const loader = getLibraryProjectLoader();
    const started = Date.now();
    let switched = false;
    const off = 'subscribe' in store && typeof store.subscribe === 'function'
      ? store.subscribe(() => {
        if (openProject()?.id !== project?.id || store.getBackend() !== backend) switched = true;
      }) : () => {};
    const check = () => {
      if (switched || ctx.signal?.aborted || ctx.isCurrent?.() === false || getLibraryProjectLoader() !== loader || openProject()?.id !== project?.id || store.getBackend() !== backend
        || !canReveal(openProject(), args.projectId)) throw new CommandError('Project changed; library reveal cancelled.');
    };
    try {
      check();
      ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, args.projectId);
      for (;;) {
        check();
        const state = loader?.getNode(args.projectId)?.state;
        if (state?.kind === 'ready') {
          const row = state.project?.documents?.find(row => row.id === args.documentId);
          if (args.documentId !== undefined && !row) throw new CommandError(`Part "${args.documentId}" was not found in library "${args.projectId}".`);
          const request = requestLibraryReveal({ projectId: args.projectId,
            ...(args.documentId !== undefined ? { documentId: args.documentId } : {}),
            ...(row?.collections?.[0] ? { collection: row.collections[0] } : {}),
          });
          ctx.viewer.leftPanelManager.open('layout-planner', 360, 'right');
          return request;
        }
        if ((state && state.kind !== 'pending' && state.kind !== 'idle') || !loader || Date.now() - started >= 15000) {
          throw new CommandError(`Library "${args.projectId}" could not be loaded.`);
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally { off(); }
  },
};
}
