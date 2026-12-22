// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-rename-open-document.ts — renames the project document that is open in the
 * editor: its manifest row AND its file, keeping its id (contract-documents-projects
 * rule 4, guard `one-rename-path.test.ts`). The one rename path for the open
 * document, shared by `web_editor_save(name)` and the editor card's "Rename…".
 * Before, the card only renamed the document in memory: the header showed the
 * new name until the next reload, the file and the row stayed "Untitled".
 */

import type { ActiveAssetContext } from '../../core/editor/active-asset-store';
import { setOpenDocumentBase } from '../../core/editor/active-asset-store';

/** True when the open document is a project document, i.e. has a row and a file to rename. */
export function isRenameableProjectDocument(doc: ActiveAssetContext['doc']): boolean {
  return doc.base.kind === 'document' && !!doc.base.path;
}

/** Renames the open project document to `name` (row + file, same id). Returns an error sentence on refusal. */
export async function renameOpenProjectDocument(
  doc: ActiveAssetContext['doc'], name: string,
): Promise<{ ok: true } | { error: string }> {
  const base = doc.base;
  if (base.kind !== 'document') return { error: 'Only a project document can be renamed in the project.' };
  const [{ getProjectStore }, tree, rules, saves, { getSceneStore }] = await Promise.all([
    import('../../core/project/project-store'),
    import('./rv-mcp-project-tree'),
    import('../../core/project/rv-project-tree'),
    import('../../core/editor/rv-save-document'),
    import('../../core/hmi/scene/scene-store-singleton'),
  ]);
  const store = getProjectStore();
  const loaded = await tree.loadProjectTree(store);
  if ('error' in loaded) return { error: String(loaded.error) };
  if (loaded.filesUnavailable) return { error: loaded.filesUnavailable.message };
  if (base.projectId && base.projectId !== loaded.projectId) return { error: 'The open project changed.' };
  const node = tree.nodeAtRelPath(loaded, base.path);
  if (!node || node.documentId !== base.documentId) {
    return { error: 'The open document is missing from the project tree.' };
  }
  const verdict = rules.canRenameInTree(loaded.roots, node.path!, name);
  if (!verdict.ok) return { error: tree.refusalSentence(verdict.reason, base.path) };
  const lock = doc.tryLock('save');
  if (!lock) return { error: 'The document is busy; retry after the current operation.' };
  try {
    const failure = await doc.document.runExclusive(async () => {
      const backend = store.getBackend();
      let failure: { error: string } | undefined;
      try { await tree.performTreeEdit(loaded, node, verdict); }
      catch (cause) { failure = { error: cause instanceof Error ? cause.message : String(cause) }; }
      if (!backend || backend !== store.getBackend() || loaded.projectId !== store.getProject()?.id) {
        return { error: 'The open project changed.' };
      }
      // Even if cleanup and rollback both failed, follow the committed row before releasing the lock.
      const row = store.getProject()?.documents?.find(d => d.id === base.documentId);
      if (!row || row.path === base.path) {
        return failure ?? { error: 'The document could not be moved to its new path.' };
      }
      saves.adoptRenamedRevision(backend, base.path, row.path);
      doc.adoptDocumentRename({ ...base, path: row.path, name: row.name }, row.name);
      getSceneStore()?.adoptDocumentRename();
      setOpenDocumentBase(doc.base);
      return failure;
    });
    if (failure) return failure;
  } finally { doc.unlock(lock); }
  const { refreshProjectLibrary } = await import('../../core/library/project-library-provider');
  await refreshProjectLibrary();
  return { ok: true };
}
