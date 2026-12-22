// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isDraftDocument } from '../drafts/drafts-verbs';
import { getActiveAssetContext, sameDocumentBase } from '../editor/active-asset-store';
import type { AssetBase } from '../editor/rv-asset-document';
import { connectFolderOf } from '../engine/rv-local-filesystem';
import { clearSceneDraft } from '../hmi/scene/rv-scene-storage';
import { deleteThumbnailSidecar } from '../library/resolve-document-thumbnail';
import { getProjectStore, type ProjectStore } from './project-store';
import { DOCUMENT_TRASH_FOLDER, documentFolderOf } from './rv-document-ops';
import { documentsOf } from './rv-project-documents';
import type { RvDocumentEntry } from './rv-project-types';

export function isDraftSource(projectId: string, relPath: string): boolean {
  return isDraftDocument(projectId, relPath);
}

/** Capture the source before baking; retire only after adopting the copy. */
export function prepareSaveAsSource(
  store: ProjectStore,
  row: RvDocumentEntry | null,
  fallbackPath: string | undefined,
) {
  const path = row?.path ?? fallbackPath;
  const draft = !!path && isDraftSource(store.getProject()?.id ?? '', path);
  return {
    folder: !draft && path ? documentFolderOf(path) : undefined,
    retire: async (name: string, slots: Map<string, string>) => {
      if (draft && row) await retireSavedDraft(store, row, name, slots);
    },
  };
}

/**
 * After Save As the scene IS the named copy (new id, contract documents-projects 4).
 * An editor bound to the source follows it, or its breadcrumb keeps the source and
 * its next Save is refused as "not the scene that is open".
 */
export function followSavedCopy(source: AssetBase | null, copy: AssetBase | null, handover: AssetBase | null): void {
  const doc = getActiveAssetContext()?.doc;
  if (copy?.kind !== 'document' || source?.kind !== 'document') return;
  if (doc?.isBound && sameDocumentBase(doc.base, source)) {
    try { doc.adoptSavedAsCopy(copy); }
    catch (error) { console.warn('[scene-store] the open editor could not follow the saved copy:', error); }
  }
  // The handover owns this object, including the queued return's identity check.
  if (handover && sameDocumentBase(handover, source)) Object.assign(handover, copy);
}

/** Called before taking the document queue, which an autosave may need too. */
export async function drainDraftAutosave(
  sourcePath: string | undefined,
  cancel: () => void,
  inFlight: Promise<void> | null,
): Promise<void> {
  if (sourcePath && isDraftSource(getProjectStore().getProject()?.id ?? '', sourcePath)) {
    cancel();
    if (inFlight) await inFlight;
  }
}

/** Keep the existing backend save/flush lifecycle inside the document queue. */
export async function withSaveBackend(save: () => Promise<string>): Promise<string> {
  const backend = getProjectStore().getBackend();
  const saveOps = connectFolderOf((backend as { directory?: unknown } | null)?.directory)?.ops;
  saveOps?.beginSave();
  try { return await save(); }
  finally {
    if (saveOps) {
      try { await backend!.flush(); } finally { saveOps.finishSave(); }
    }
  }
}

/** The named copy is already active; retirement must never fail its save. */
export async function retireSavedDraft(
  store: ProjectStore,
  row: RvDocumentEntry,
  name: string,
  slotRevisions: Map<string, string>,
): Promise<void> {
  try {
    await retireDraft(store, row.id);
    const slot = `draft/${row.id}`;
    const io = await import('../hmi/scene/rv-scene-glb-io');
    await io.dropSceneGlbBody(slot).catch(() => {});
    slotRevisions.delete(slot);
    clearSceneDraft(row.id);
  } catch (error) {
    console.warn('[scene-store] the source draft could not be retired:', error);
    await import('../hmi/problems-store').then(({ reportProblem }) => {
      reportProblem({
        id: `draft-save-as-retire:${row.id}`, code: 'draft-save-as-retire',
        severity: 'warning', title: 'Document saved; original draft could not be moved to the trash',
        detail: `"${name}" was saved. The original draft "${row.name}" could not be retired. ${String(error)}`,
      });
    }).catch(error => console.warn('[scene-store] could not report draft retirement failure:', error));
  }
}

async function retireDraft(store: ProjectStore, documentId: string): Promise<void> {
  const backend = store.getBackend();
  if (!backend?.writable) throw new Error('This project cannot be written to.');
  const row = documentsOf(store.getProject()).find(d => d.id === documentId);
  if (!row) return;

  let sourceBytes: Uint8Array | null = null;
  let sourceRemovalStarted = false;
  try {
    sourceBytes = (await backend.readDocument(row.path))?.bytes ?? null;
    if (sourceBytes) {
      // Match retireDocument's names and create-only collision handling.
      const file = row.path.split('/').pop() ?? row.path;
      let target = `${DOCUMENT_TRASH_FOLDER}/${file}`;
      for (let n = 2; n < 100 && (await backend.readDocument(target).catch(() => null).then(r => r?.bytes ?? null)); n++) {
        const dot = file.lastIndexOf('.');
        const stem = dot > 0 ? file.slice(0, dot) : file;
        const ext = dot > 0 ? file.slice(dot) : '';
        target = `${DOCUMENT_TRASH_FOLDER}/${stem} ${n}${ext}`;
      }
      await backend.writeDocument(target, sourceBytes, { expectedRevision: 'create' });
      sourceRemovalStarted = true;
      await backend.deleteDocument(row.path);
    }
    const committed = await store.applyManifestDelta(current => ({
      ...current, documents: documentsOf(current).filter(d => d.id !== documentId),
    }));
    if (!committed) throw new Error('The draft manifest could not be updated.');
  } catch (error) {
    // The durable-first delta kept the row; restore its bytes create-only.
    if (sourceRemovalStarted && sourceBytes) {
      try {
        if (!await backend.readDocument(row.path)) {
          await backend.writeDocument(row.path, sourceBytes, { expectedRevision: 'create' });
        }
      } catch (restoreError) {
        throw new Error(`"${row.name}" could not be restored to "${row.path}"; its bytes remain in the project trash. ${String(error)} ${String(restoreError)}`);
      }
    }
    throw error;
  }
  await deleteThumbnailSidecar(backend, row.thumbnail, documentId);
}
