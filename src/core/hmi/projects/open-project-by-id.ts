// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * open-project-by-id — "open THIS project, and tell me what happened".
 *
 * Extracted from `ProjectsDashboardHost.handleOpenProject` (plan-478 Phase 3),
 * which the host keeps calling: the verb's behaviour is unchanged, it is just
 * no longer welded to a `void runVerb(...)` that nobody can await.
 *
 * Two things the inline version could not do, and both are why the recents
 * chain needs it:
 *
 *  - **it is awaitable to the END of the open**, not to the start of a
 *    fire-and-forget verb (SOL R2 F3: `runVerb`'s `busy` ends with its own
 *    callback, which says nothing about the load);
 *  - **it answers WHY** — `cancelled` (the dirty guard), `denied` (grant
 *    refused), `missing` (handle evicted or folder moved) and `failed` are
 *    four different things the caller must react to differently, where a bare
 *    `false` made them one.
 *
 * ## Three backends, three verbs (SOL R1 F4)
 *
 * `openRecentProject` needs a folder HANDLE, so it can only ever bring back a
 * `folder` project. A browser project comes back through
 * `openWorkspaceProject()`, a bundled one through `openBundledProject(id)`.
 * Routing on the entry's recorded `backend` is what keeps a recent of a browser
 * document from silently failing — and, since plan-2331 B2, routing a bundled
 * entry by its `projectId` through the registry is what keeps a recent of one
 * bundled project from opening another one (the demo) instead.
 *
 * ## Identity is the PAIR (SOL R2 F5)
 *
 * "Already open" is `(projectId, backend)`, never the id alone: DemoRealvirtual
 * exists under one id both as the bundled HTTP fallback and as a linked folder,
 * and treating the folder click as navigation is what left it permanently
 * read-only (the comment at `ProjectsDashboardHost.tsx:691` names that bug).
 *
 * ## …and the source (plan-2394 §2.9)
 *
 * A browser folder and a ready CONNECT row with the same project id are one project. Resolve the
 * preferred CONNECT source before checking whether it is already open; otherwise use the browser
 * folder. Explicit CONNECT link targets still name their link. Backend identity keeps bundled
 * projects distinct from writable folders.
 */

import { prepareOpen, type OpenRequest, OpenSupersededError, type DocumentOpenContext } from '../../engine/rv-document-open';
import type { RecentBackend } from '../../project/rv-project-recents';
import type { BundledRegistry } from '../../project/rv-bundled-registry';
import type { ProjectReadProvider } from '../../project/backends/project-backend';

export type OpenProjectResult =
  | 'opened'
  | 'already-open'
  | 'cancelled'
  | 'denied'
  | 'missing'
  | 'failed'
  | 'superseded';

export interface OpenProjectTarget {
  projectId: string;
  backend: RecentBackend;
  /** plan-2394: open this CONNECT link (`lpf_…`) rather than a browser folder. */
  connectFolderId?: string;
  /** Browser folder target: same project id = same project; ready CONNECT wins, browser otherwise. */
  browserFolder?: boolean;
}

/** What the verb needs from the world. Injected so it runs without React. */
export interface OpenProjectDeps {
  /** The ready CONNECT link for this project id, from the current list; absent means unavailable. */
  readyConnectFolderId?(projectId: string): string | null | Promise<string | null>;
  /** The open project's identity pair, or null when nothing is open. */
  currentProject(): { id: string; backend: RecentBackend | null; sourceKey?: string | null } | null;
  /** Is this id one of the LINKED folder rows? */
  isLinked(projectId: string): boolean;
  resolveLinkedOpen(projectId: string):
    Promise<{ kind: 'ready'; dir: FileSystemDirectoryHandle }
      | { kind: 'denied' | 'missing' }>;
  store: {
    beginProjectOpen?(): void;
    selectCurrentProject?(): void;
    getBundledRegistry?(): BundledRegistry;
    getBackend?(): unknown;
    getReadProvider?(): ProjectReadProvider | null;
    /** Opens a bundled project of the registry by id; throws for an unknown id. */
    openBundledProject(projectId: string, openContext?: DocumentOpenContext): Promise<boolean>;
    openWorkspaceProject(opts?: { openContext?: DocumentOpenContext }): Promise<boolean>;
    openRecentProject(projectId: string, opts?: { openContext?: DocumentOpenContext }): Promise<boolean>;
    openProjectFolder(dir: FileSystemDirectoryHandle, opts?: { openContext?: DocumentOpenContext }): Promise<boolean>;
    /** plan-2394: open a CONNECT link without dialog or prompt. */
    openConnectFolder?(folderId: string, opts?: { openContext?: DocumentOpenContext }): Promise<boolean>;
  };
  /** Refresh the linked list after a folder open (the host's `refreshLinked`). */
  afterLinkedOpen?(): Promise<unknown>;
  /**
   * Report what the handle lookup found, so a recents click paints the same
   * row states as the project list does (F7) instead of a second vocabulary.
   */
  onRowState?(projectId: string, state: 'ready' | 'denied' | 'missing'): void;
}

/** Resolve browser folder targets by project id before guards, identity checks or handle access. */
export async function preferredProjectTarget(target: OpenProjectTarget, deps: OpenProjectDeps): Promise<OpenProjectTarget> {
  if (target.backend !== 'folder' || target.connectFolderId) return target;
  try {
    const connectFolderId = await deps.readyConnectFolderId?.(target.projectId);
    return connectFolderId ? { ...target, connectFolderId } : target;
  } catch {
    return target;
  }
}

export async function openProjectById(
  target: OpenProjectTarget,
  deps: OpenProjectDeps,
  inherited?: DocumentOpenContext | OpenRequest,
): Promise<OpenProjectResult> {
  const openContext = prepareOpen('project-switch', target.projectId, inherited);
  try {
    openContext.check();
    deps.store.beginProjectOpen?.();
    if (target.backend === 'folder' && !target.connectFolderId && deps.readyConnectFolderId !== undefined) {
      target = await preferredProjectTarget(target, deps);
    }
    openContext.check();
    const settled = async (opening: Promise<boolean>, refused: OpenProjectResult): Promise<OpenProjectResult> => {
      const opened = await opening;
      openContext.check();
      // The store commits a real switch. Republishing the current project also returns true.
      return opened ? 'opened' : refused;
    };
    const current = deps.currentProject();
    const currentConnect = current?.sourceKey?.startsWith('connect:') ? current.sourceKey : null;
    const sameSource = target.connectFolderId
      ? currentConnect === `connect:${target.connectFolderId}`
      : target.browserFolder ? currentConnect === null : true;
    if (current && current.id === target.projectId && current.backend === target.backend && sameSource) {
      deps.store.selectCurrentProject?.();
      return 'already-open';
    }

    if (target.connectFolderId) {
      if (!deps.store.openConnectFolder) return 'failed';
      return await settled(deps.store.openConnectFolder(target.connectFolderId, { openContext }), 'missing');
    }
    if (target.backend === 'browser') {
      return await settled(deps.store.openWorkspaceProject({ openContext }), 'cancelled');
    }
    if (target.backend === 'bundled') {
      return await settled(deps.store.openBundledProject(target.projectId, openContext), 'cancelled');
    }

    // folder — linked rows resolve their handle (and prompt) first, so
    // "no handle stored" and "grant refused" stay two different answers.
    if (deps.isLinked(target.projectId)) {
      const resolved = await deps.resolveLinkedOpen(target.projectId);
      openContext.check();
      if (resolved.kind !== 'ready') {
        deps.onRowState?.(target.projectId, resolved.kind);
        return resolved.kind;
      }
      deps.onRowState?.(target.projectId, 'ready');
      const ok = await deps.store.openProjectFolder(resolved.dir, { openContext });
      openContext.check();
      if (!ok) return 'cancelled';
      openContext.commit();
      await deps.afterLinkedOpen?.();
      openContext.check();
      return 'opened';
    }
    return await settled(deps.store.openRecentProject(target.projectId, { openContext }), 'cancelled');
  } catch (error) {
    if (error instanceof OpenSupersededError || !openContext.current()) return 'superseded';
    // A throw is the store's own failure surface; the host already reports it
    // as "That project could not be opened."
    const { reportOpenFailure } = await import('../open-failure-report');
    reportOpenFailure(openContext, { kind: 'project', name: target.projectId, reason: error });
    return 'failed';
  }
}
