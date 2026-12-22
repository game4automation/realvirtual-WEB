// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { documentOpenContext, assertOwns, type DocumentOpenContext } from '../core/engine/rv-document-open';
import type { BootContext } from './boot-context';
import type { RvProject } from '../core/project/rv-project-types';
import type { AssetBase } from '../core/editor/rv-asset-document';
import { documentsOf } from '../core/project/rv-project-documents';
import { resolveDocumentId } from '../core/project/rv-doc-alias';
import { getProjectStore } from '../core/project/project-store';

/** The ?doc= open callback, invoked only after project routing has resolved. */
export async function openDeepLinkDocument(
  ctx: Pick<BootContext, 'viewer' | 'sceneStore' | 'resumeBootMode' | 'libraryProjectLoader'>,
  id: string,
  project: RvProject | null,
  openContext: DocumentOpenContext = documentOpenContext(id),
): Promise<void> {
  const store = getProjectStore();
  const row = documentsOf(project).find(d => d.id === resolveDocumentId(id));
  // A routing miss must reach openDocument so its membership error can trigger
  // the existing browser/bundled fallback; it must not decide a mode here.
  if (!row) return ctx.sceneStore.openDocument(id, { openContext });
  const [{ readDocumentMode }, { resumeModeOf }] = await Promise.all([
    import('../core/project/rv-document-mode-store'), import('../core/project/rv-document-mode'),
  ]);
  const backend = store.getBackend()?.kind ?? null;
  const lastMode = backend && project ? await readDocumentMode(backend, project.id, row.id) : null;
  assertOwns(openContext);
  await ctx.sceneStore.openDocument(row.id, { openContext, name: row.name, modeDecidedByCaller: true, intent: 'explicit' });
  assertOwns(openContext);
  const openedBase = ctx.sceneStore.documentIdentity?.()
    ?? { kind: 'document' as const, documentId: row.id, name: row.name, path: row.path };
  ctx.resumeBootMode = resumeModeOf({ lastMode, declaredMode: typeof row.mode === 'string' ? row.mode : null,
    isDemo: project?.kind === 'demo', has: m => ctx.viewer.modes.has(m), sessionMode: null });
  // This inventory must also run when the editor never loads. It follows the
  // visible open and cannot delay or fail the boot's mode decision.
  void inventoryLinkedDocumentDrafts(ctx, project, openedBase)
    .catch(e => console.warn('[main] Could not inventory editor drafts after the document link:', e));
}

/** Late results may only describe the document and project that started this inventory. */
export async function inventoryLinkedDocumentDrafts(
  ctx: Pick<BootContext, 'sceneStore' | 'libraryProjectLoader'>, project: RvProject | null, openedBase: AssetBase,
): Promise<void> {
  const store = getProjectStore();
  const [{ inventoryEditorDrafts }, { recoverableLibraryIds }, identity, notices, drafts] = await Promise.all([
    import('../core/editor/rv-editor-draft-recovery'), import('../core/library/library-document-edit'),
    import('../core/editor/active-asset-store'), import('../core/hmi/scene/rv-scene-live-sync'),
    import('../core/ops/rv-document-drafts'),
  ]);
  const inventory = await inventoryEditorDrafts(project?.id ?? null,
    recoverableLibraryIds(ctx.libraryProjectLoader.getNodes()), {
      live: drafts.sharedDocumentFrame(openedBase), livingDoc: ctx.sceneStore.livingDocument?.() ?? null,
    });
  // A later navigation owns the screen; a delayed inventory must not describe it.
  if ((store.getProject()?.id ?? null) !== (project?.id ?? null)) return;
  const current = ctx.sceneStore.documentIdentity();
  if (!identity.sameDocumentBase(current, openedBase)) return;
  // The editor can finish opening B while this asynchronous inventory of A
  // is still in flight. Do not resurrect a notice it has just withdrawn.
  const editing = identity.getActiveAssetContext();
  if (editing && inventory.base && identity.sameDocumentBase(editing.doc.base, inventory.base)) return;
  if (inventory.root && inventory.base && !identity.sameDocumentBase(openedBase, inventory.base)) {
    notices.reportForeignEditorDraft({ ...inventory.root, draftStamp: inventory.stamp, base: inventory.base, name: inventory.name ?? 'Document',
      openedName: 'name' in openedBase ? openedBase.name : 'Document' });
  }
}
