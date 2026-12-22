// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-row-open — what a click on a "via CONNECT" row of the Projects list does (plan-2394).
 *
 * Out of `ProjectsDashboardHost` so a test runs the host's own open logic (the host cannot be
 * mounted in a test): the same switch as every other row (`switchProjectThenUnload`: dirty guard,
 * editor departure, model unload of the project left), opened through CONNECT by the link id — no
 * file dialog, no permission prompt, no IndexedDB handle, no `rv-project/linked` row.
 */

import { prepareOpen, type DocumentOpenContext } from '../../engine/rv-document-open';
import { hasReportedOpenFailure } from '../open-failure-report';
import { openProjectById, type OpenProjectDeps } from './open-project-by-id';
import {
  switchProjectThenUnload,
  type ProjectSwitchUnloadTarget,
  type ProjectSwitchViewerLike,
} from './unload-after-project-switch';
import type { ConnectProjectFolderRow } from '../../project/connect/connect-folder-types';

export type ConnectRowOpenOutcome =
  /** Opened, or it was already the open project: show the project view. */
  | 'show-project'
  /** The user cancelled a guard; nothing changed. */
  | 'cancelled'
  /** Refresh the rows without repeating the store's named failure. */
  | 'reported'
  /** Not opened; `message` says why (the store's warning, or a generic sentence). */
  | { message: string };

export interface ConnectRowOpenDeps {
  store: OpenProjectDeps['store'] & {
    getBackend(): unknown;
    getSnapshot(): { sourceKey?: string | null; warnings: string[] };
  };
  sceneStore: ProjectSwitchUnloadTarget | null | undefined;
  viewer: ProjectSwitchViewerLike | null | undefined;
}

export async function openConnectRow(
  row: Pick<ConnectProjectFolderRow, 'id' | 'projectId'>,
  deps: ConnectRowOpenDeps,
  inherited?: DocumentOpenContext,
): Promise<ConnectRowOpenOutcome> {
  if (deps.store.getSnapshot().sourceKey === `connect:${row.id}`) return 'show-project';
  const openContext = prepareOpen('project-switch', row.projectId, inherited);
  const { result } = await switchProjectThenUnload(
    deps.store,
    openContext => openProjectById(
      { projectId: row.projectId, backend: 'folder', connectFolderId: row.id },
      { currentProject: () => null, isLinked: () => false, resolveLinkedOpen: async () => ({ kind: 'missing' }), store: deps.store }, openContext,
    ),
    (res) => res === 'opened',
    deps.sceneStore,
    deps.viewer,
    { askEditor: true, openContext },
  );
  openContext.check();
  if (result === null || result === 'cancelled') return 'cancelled';
  if (result === 'opened' || result === 'already-open') return 'show-project';
  if (hasReportedOpenFailure(openContext)) return 'reported';
  return { message: deps.store.getSnapshot().warnings.join(' ') || 'That project could not be opened.' };
}
