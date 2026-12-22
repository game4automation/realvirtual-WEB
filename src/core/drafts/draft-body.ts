// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { getProjectStore } from '../project/project-store';
import { getSceneStore } from '../hmi/scene/scene-store-singleton';
import { createDocument } from '../project/rv-document-ops';
import { newDocumentId } from '../project/rv-project-documents';
import { allowedModesOf, isModeAllowedForRow } from '../project/rv-document-mode';
import { newDocumentNameFor } from '../hmi/projects/dashboard-documents';
import { openProjectDocument } from '../hmi/projects/open-recent-entry';
import { openDocumentAsWorkingScene } from '../hmi/projects/ProjectsDashboardHost';
import { closeProjectsDashboard } from '../hmi/projects/projects-dashboard-store';
import { DRAFTS_FOLDER } from './drafts-verbs';

export async function newDraft(viewer: RVViewer, signal?: AbortSignal, isCurrent?: () => boolean) {
  const store = getProjectStore();
  let backend = store.getBackend();
  let openId = viewer.documentOpenId;
  const current = () => !signal?.aborted && isCurrent?.() !== false
    && store.getBackend() === backend && viewer.documentOpenId === openId;
  if (!await store.guardPlannerArrival()) throw new Error('New document cancelled.');
  if (!current()) throw new Error('Document changed.');
  if (store.getProject()?.id !== 'workspace-default') {
    if (!await store.openWorkspaceProject({ skipDirtyGuard: true })) throw new Error('Browser project could not be opened.');
    backend = store.getBackend();
    openId = viewer.documentOpenId;
  }
  if (!current() || backend?.kind !== 'browser') throw new Error('Document changed.');
  const project = store.getProject()!;
  const created = await createDocument({
    getBackend: () => backend, getProject: () => project,
    replaceManifest: async next => {
      if (store.getBackend() === backend) await store.replaceManifest(next);
    },
  }, newDocumentNameFor(DRAFTS_FOLDER), { folder: DRAFTS_FOLDER, documentId: newDocumentId() });
  if (!current()) throw new Error('Document changed.');
  const modes = viewer.modes;
  const row = store.getSnapshot().documents.find(d => d.id === created.documentId);
  // Match Open in editor's mode/row rule; a workspace lock also has to permit entry.
  const editorAvailable = modes.has('editor') && (!modes.lockedMode || modes.lockedMode === 'editor')
    && isModeAllowedForRow(allowedModesOf(row), 'editor', id => modes.descriptor?.(id)?.runtime);
  const outcome = await openProjectDocument({
    projectId: project.id, projectName: project.name, backend: 'browser', documentId: created.documentId,
    ...(editorAvailable ? { targetMode: 'editor' } : {}),
  }, {
    modes: viewer.modes,
    currentProject: () => ({ id: store.getProject()!.id, backend: store.getSnapshot().backendKind }),
    isLinked: () => false, resolveLinkedOpen: async () => ({ kind: 'missing' }),
    store,
    isDemoProject: () => false, isProjectWritable: () => true,
    documents: () => store.getSnapshot().documents,
    openDocument: (id, token, mode, context) => openDocumentAsWorkingScene(viewer, getSceneStore()!, store.getSnapshot().documents, id, token, mode, context),
    notify: message => { throw new Error(message); }, forget: () => {},
  });
  if (outcome !== 'opened') throw new Error(`New document could not be opened: ${outcome}`);
  closeProjectsDashboard();
  return { documentId: created.documentId, projectId: project.id, path: created.relPath, name: created.name };
}
