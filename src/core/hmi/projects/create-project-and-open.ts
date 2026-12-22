// SPDX-License-Identifier: AGPL-3.0-only

import type { ProjectStore } from '../../project/project-store';
import { createProjectFromScenes } from '../../project/rv-project-create';
import { canonicalNameOf } from '../../project/rv-project-types';
import { createDocument } from '../../project/rv-document-ops';
import { openProjectDocument, type OpenChainBaseDeps } from './open-recent-entry';
import { closeProjectsDashboard, setProjectsSelection, setProjectsView } from './projects-dashboard-store';

/** Create bytes and their row before the first normal document open. */
export async function createProjectAndOpen(
  parent: FileSystemDirectoryHandle,
  name: string,
  store: ProjectStore,
  refreshLinked: () => Promise<unknown>,
  refreshListings: () => Promise<unknown>,
  openChainDeps: (() => OpenChainBaseDeps) | null,
): Promise<void> {
  store.beginProjectOpen?.();
  const dir = await parent.getDirectoryHandle(canonicalNameOf(name), { create: true });
  const result = await createProjectFromScenes(dir, name, []);
  if (!result.ok) throw new Error(result.message);

  const opened = await store.openProjectFolder(dir);
  if (!opened) throw new Error('The project was created but could not be opened.');
  await refreshLinked();
  setProjectsView('project');

  // In the project ROOT ('' — a real target since the folder rule was
  // generalised), so the newborn project is one file, not a `scenes/` tree.
  const created = await createDocument(store, 'empty', { folder: '' });
  await refreshListings();
  setProjectsSelection({ kind: 'document', documentId: created.documentId });
  await store.flush();
  if (!openChainDeps) return;

  // The load runs behind the dashboard. No dirty guard is needed and none is
  // wanted: the scene being replaced belongs to the project we just left, and
  // `openProjectFolder` above already ran its own guard over it.
  const snapshot = store.getSnapshot();
  if (!snapshot.project || !snapshot.backendKind) return;
  const outcome = await openProjectDocument({
    projectId: snapshot.project.id, backend: snapshot.backendKind,
    projectName: snapshot.project.name ?? name, documentId: created.documentId,
  }, { ...openChainDeps(), confirmDiscardDirtyScene: undefined, forget: () => {} });
  if (outcome === 'opened') closeProjectsDashboard();
}
