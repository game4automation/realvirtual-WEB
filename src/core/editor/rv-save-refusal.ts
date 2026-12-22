// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isSharedModelExportLocked, SHARED_MODEL_EXPORT_REFUSAL } from '../share/rv-share-store';
import { getProjectStore } from '../project/project-store';
import type { AssetDocument } from './rv-asset-document';
import { decideSaveVerb, plannerSaveTargetFor, saveTargetBackendOf } from './rv-save-document';

/**
 * The refusal a save of `doc` would answer, decided BEFORE any name prompt and
 * without writing: the same routing as {@link saveDocument}, so a Save As that
 * cannot happen (a shipped demo project, a read-only source) says so first
 * instead of asking for a name it will then refuse. Null = go ahead and ask.
 */
export async function saveRefusalBeforePrompt(
  doc: AssetDocument,
  opts: { forceNamePrompt?: boolean } = {},
): Promise<string | null> {
  if (isSharedModelExportLocked()) return SHARED_MODEL_EXPORT_REFUSAL;
  if (doc.base.kind === 'document' && (!doc.base.path || doc.isBound)) {
    const store = await plannerSaveTargetFor(doc.base);
    if (!store) return `"${doc.base.name || 'This scene'}" is not the scene that is open — switch back to it to save.`;
    const snap = store.getSnapshot();
    const decision = decideSaveVerb(
      { lineage: 'planner', open: !!snap?.draft, transient: snap?.transient === true },
      getProjectStore().getBackend(),
    );
    return decision.verb === 'blocked' || !snap ? decision.reason ?? 'This scene cannot be saved.' : null;
  }
  const backend = saveTargetBackendOf(doc.base);
  const routed = decideSaveVerb({ lineage: 'editor', base: doc.base, name: doc.name }, backend);
  if (routed.verb === 'blocked' || !backend) return routed.reason ?? 'This document cannot be saved.';
  if (doc.base.kind === 'libraryDocument' && opts.forceNamePrompt) {
    return '"Save as…" is not available for a library document — use Copy into project.';
  }
  return null;
}
