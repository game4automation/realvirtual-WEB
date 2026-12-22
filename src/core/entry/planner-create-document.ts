// SPDX-License-Identifier: AGPL-3.0-only
// document.create with mintId (plan-2321): lazy body, keeps the eager graph small.
import type { RVViewer } from '../rv-viewer';
import { getProjectStore } from '../project/project-store';
import { getSceneStore } from '../hmi/scene/scene-store-singleton';

export async function createMintedDocument(viewer: RVViewer, name: string | undefined, folder: string | undefined,
  signal: AbortSignal | undefined, isCurrent: (() => boolean) | undefined) {
  const store = getProjectStore();
  const backend = store.getBackend();
  const project = store.getProject();
  if (!backend?.writable || !project) throw new Error('No writable project is open.');
  const { createDocument } = await import('../project/rv-document-ops');
  const { newDocumentId } = await import('../project/rv-project-documents');
  if (signal?.aborted || isCurrent?.() === false || store.getBackend() !== backend) throw new Error('Document changed.');
  const created = await createDocument({
    getBackend: () => backend, getProject: () => project,
    replaceManifest: async next => {
      if (store.getBackend() === backend) await store.replaceManifest(next);
    },
  }, name ?? 'Untitled', { folder, documentId: newDocumentId() });
  let opened = false;
  if (!signal?.aborted && isCurrent?.() !== false && store.getBackend() === backend) {
    await getSceneStore()!.openDocument(created.documentId);
    opened = getSceneStore()?.openDocumentId === created.documentId;
  }
  return { ok: true, documentId: created.documentId, openId: viewer.documentOpenId, opened };
}
