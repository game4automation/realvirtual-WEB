// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * dashboard-tree-move-io — the IO `applyTreeMove` writes through when the Projects dashboard moves or
 * renames a tree row (plan-703 Phase 5 rest, F12/F13). Out of `ProjectsDashboardHost` so a test runs
 * exactly this wiring (plan-2394 rework 2); the host builds it per call, never memoised, because it
 * closes over the backend and manifest as they are now.
 */

import { applyTreeMove, docsIndexIO, treeManifestWriter, type TreeMoveIO, type TreeMovePlan } from '../../project/rv-project-tree-move';
import type { ProjectStore } from '../../project/project-store';
import { assertTreeListingAvailable, type ProjectBackend, type ProjectFileListing } from '../../project/backends/project-backend';
import { readProjectFolders, withProjectFolders } from '../../project/rv-project-types';

/** Keep the physical deletion and the queued manifest delta bound to the same project. */
export async function deleteDashboardEmptyFolder(
  store: Pick<ProjectStore, 'getBackend' | 'getProject' | 'applyManifestDelta'>,
  path: string,
  unavailable?: ProjectFileListing['unavailable'],
  expected?: { backend: ProjectBackend | null; projectId: string },
) {
  assertTreeListingAvailable(unavailable);
  const backend = expected ? expected.backend : store.getBackend();
  const projectId = expected ? expected.projectId : store.getProject()?.id;
  const assertCurrent = (manifestId = projectId) => {
    if (!projectId || manifestId !== projectId || store.getProject()?.id !== projectId
      || store.getBackend() !== backend) {
      throw new Error('The project changed. Select the folder again.');
    }
  };
  assertCurrent();
  if (!backend?.writable) throw new Error('The project is not writable.');
  await backend.deleteEmptyFolder?.(path);
  assertCurrent();
  const written = await store.applyManifestDelta(current => {
    // The store may queue this callback behind another manifest write.
    assertCurrent(current.id);
    return withProjectFolders(current, readProjectFolders(current).filter(folder => folder !== path));
  });
  assertCurrent(written?.id);
  return written;
}

/** An accepted same-folder GLB rename uses the document card's verb, including its
 * open-workspace update. Moves, folders and attachments retain the tree's full plan. */
export async function applyDashboardTreeEdit(
  io: TreeMoveIO,
  plan: TreeMovePlan,
  scenes: { rename(id: string, name: string): Promise<void> } | null | undefined,
): Promise<{ destination: string; docsIndexRows: number }> {
  const { from, to, documentId } = plan;
  const folder = from.slice(0, from.lastIndexOf('/') + 1);
  if (!scenes || !documentId || plan.folder || !/\.glb$/i.test(from) || !/\.glb$/i.test(to)
    || to.slice(0, to.lastIndexOf('/') + 1) !== folder) {
    const { docsIndexRows } = await applyTreeMove(io, plan);
    return { destination: to, docsIndexRows };
  }

  const project = await io.readManifest();
  if (!project || project.id !== plan.rootId || !project.documents?.some(row => row.id === documentId && row.path === from)) {
    throw new Error('The document changed. Select it again.');
  }
  await scenes.rename(documentId, to.slice(folder.length, -4));
  // The card probes again for concurrent creates. Follow its actual free name.
  const current = await io.readManifest();
  const renamed = current?.documents?.find(row => row.id === documentId);
  if (current?.id !== project.id || !renamed || renamed.path === from) {
    throw new Error('The document could not be moved to its new path.');
  }
  return { destination: renamed.path, docsIndexRows: 0 };
}

export function dashboardTreeMoveIO(
  store: Pick<ProjectStore, 'getBackend' | 'getProject' | 'applyManifestDelta' | 'getSourceKey'>,
  unavailable?: ProjectFileListing['unavailable'],
): TreeMoveIO | null {
  assertTreeListingAvailable(unavailable);
  const backend = store.getBackend();
  if (!backend?.writable) return null;
  const readBytes = async (relPath: string): Promise<Blob | null> => {
    const resolved = await backend.readDocumentUrl(relPath);
    if (!resolved) return null;
    try { return await (await fetch(resolved.url)).blob(); } finally { resolved.release(); }
  };
  return {
    readBytes,
    writeBytes: async (relPath, blob) => {
      // The tree move's destination (the only caller, `applyTreeMove`): CREATE-ONLY
      // (plan-2394 rework 2). A file that appeared there after the move checked the
      // name is a conflict, and the source stays untouched; never overwritten.
      await backend.writeDocument(
        relPath, new Uint8Array(await blob.arrayBuffer()), { expectedRevision: 'create' });
    },
    deleteBytes: relPath => backend.deleteDocument(relPath),
    deferSourceRemoval: backend.kind === 'browser',
    sourceKey: store.getSourceKey(),
    readManifest: async () => store.getProject(),
    writeManifest: treeManifestWriter(store, backend),
    // The attachment index (shared with web_project_tree; revision-bound on CONNECT, plan-2394).
    ...docsIndexIO(backend, readBytes),
  };
}
