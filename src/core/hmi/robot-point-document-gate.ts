// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Save authority shared by robot commands, independently of point-editor feature activation. */
import { getActiveAssetContext, getActiveAssetVersion } from '../editor/active-asset-store';
import { decideSaveVerb, saveTargetBackendOf } from '../editor/rv-save-document';
import { getActiveEditTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-singleton';
import { getProjectStore } from '../project/project-store';
import { isSharedModelExportLocked } from '../share/rv-share-store';
import { getLibrarySourcesSnapshot } from '../library/library-source-registry';
import { libraryNodeOf } from '../library/library-save-target';

const documentFacts: unknown[] = [], nextDocumentFacts: unknown[] = [];
let documentReason: string | undefined;
/** Diagnostics: counts persistence decisions, not reads of unchanged facts. */
export const robotDocumentWork = { decisions: 0 };
export function clearDocumentFacts(): void {
  documentFacts.length = 0; nextDocumentFacts.length = 0; documentReason = undefined;
}

/** Uses the same synchronous persistence decision as Save; foreign/transient documents refuse edits. */
export function robotPointDocumentRefusal(): string | undefined {
  const asset = getActiveAssetContext(), scene = getSceneStore();
  const base = asset?.doc.base ?? null, name = asset?.doc.name;
  const backend = saveTargetBackendOf(base);
  const origin = base as { libraryProjectId?: string; providerId?: string; sourceId?: string } | null;
  const libraryId = origin?.libraryProjectId ?? (origin?.providerId === 'library-projects' ? origin.sourceId : undefined);
  const library = libraryId ? libraryNodeOf(libraryId) : null;
  // Read mutable authority facts, but allocate the Save subject/decision only on a transition.
  nextDocumentFacts[0] = asset;
  nextDocumentFacts[1] = base;
  nextDocumentFacts[2] = name;
  nextDocumentFacts[3] = backend;
  nextDocumentFacts[4] = backend?.writable;
  nextDocumentFacts[5] = getProjectStore().getSnapshot();
  nextDocumentFacts[6] = getActiveAssetVersion();
  nextDocumentFacts[7] = isSharedModelExportLocked();
  nextDocumentFacts[8] = !!scene?.getSnapshot().draft;
  nextDocumentFacts[9] = scene?.isTransient() ?? true;
  nextDocumentFacts[10] = getLibrarySourcesSnapshot();
  nextDocumentFacts[11] = library?.state;
  nextDocumentFacts[12] = library?.hint;
  nextDocumentFacts[13] = library?.label;
  nextDocumentFacts[14] = getActiveEditTarget().assetDocument?.lockOwner;
  let changed = documentFacts.length !== nextDocumentFacts.length;
  for (let i = 0; i < nextDocumentFacts.length; i++) {
    if (documentFacts[i] !== nextDocumentFacts[i]) { changed = true; documentFacts[i] = nextDocumentFacts[i]; }
  }
  documentFacts.length = nextDocumentFacts.length;
  if (!changed) return documentReason;
  robotDocumentWork.decisions++;
  const lock = getActiveEditTarget().assetDocument?.lockOwner;
  if (lock) return documentReason = lock.kind === 'test-run' ? 'Stop the test run to teach' : 'The document is locked';
  const decision = decideSaveVerb(asset
    ? { lineage: 'editor', base: asset.doc.base, name: asset.doc.name }
    : { lineage: 'planner', open: !!nextDocumentFacts[8], transient: !!nextDocumentFacts[9] });
  return documentReason = decision.verb === 'save' ? undefined : decision.reason ?? 'Save the document into a project before editing points';
}

