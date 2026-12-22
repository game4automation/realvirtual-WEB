// SPDX-License-Identifier: AGPL-3.0-only

import type { ProjectStore } from './project-store';
import { getLocalStorage } from '../rv-safe-storage';
import { LS_KEY_SCENE_GLB_PREFIX } from '../storage/rv-scene-glb-store';
import { isEmptyDocument } from './rv-document-empty';

/** Browser pointer only: do not read a draft body, or assume failed storage is empty. */
export function documentHasDraft(documentId: string): boolean {
  const storage = getLocalStorage();
  return !storage || storage.getItem(`${LS_KEY_SCENE_GLB_PREFIX}draft/${documentId}`) !== null;
}

/** Called lazily by UI opens and visible dashboard rows, never by boot or agents. */
export async function isProjectDocumentEmpty(store: ProjectStore, documentId: string): Promise<boolean> {
  const row = store.getSnapshot().documents.find(d => d.id === documentId);
  const backend = store.getBackend();
  if (!row || !backend) return false;
  return isEmptyDocument({
    sizeBytes: row.sizeBytes,
    hasDraft: () => documentHasDraft(documentId),
    readBytes: async () => (await backend.readDocument({ id: row.id, path: row.path }))?.bytes ?? null,
  });
}
