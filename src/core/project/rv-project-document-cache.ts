// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { showcaseCacheEquals } from './rv-project-documents';
import { classificationEquals } from './rv-document-classification';
import { documentInfoCacheEquals } from './rv-document-info';
import { keepDroppedDocumentInfo, preserveLongerDocumentInfo, protectedSummaryLength, sameKeptText } from './rv-document-info-kept';
import { documentKeyOf, documentOfEntry, EXTRAS_SCAN_GENERATION } from './rv-project-documents';
import type { TieredDocumentEntry } from './rv-project-tiers';
import type { RvDocumentEntry, RvProject } from './rv-project-types';

/**
 * Point the scan-derived display rows at the authored rows the adopt just wrote.
 *
 * Without this the listing would keep showing the transient path-id for the
 * rest of the session, because the two halves are keyed differently: the folder
 * backend re-attaches manifest rows BY PATH before `documentsFromLists` sees
 * them (that pre-merge is the only reason an authored id survives a folder
 * listing at all), while the in-memory `_userDocuments` came from the listing
 * before the rows existed. Merging by path here is the same join, one layer up.
 *
 * The manifest row wins on every field it has — that is what "the row is the
 * truth" means — except the classification, which the scan may have read out of
 * the file just now and a freshly adopted row does not carry yet.
 */
export function repointToManifestRows(
  documents: readonly RvDocumentEntry[],
  project: RvProject,
): RvDocumentEntry[] {
  const rows = new Map<string, RvDocumentEntry>();
  for (const row of project.documents ?? []) {
    if (typeof row?.path === 'string') rows.set(row.path.replace(/\\/g, '/'), row);
  }
  if (rows.size === 0) return [...documents];
  return documents.map((doc) => {
    const row = rows.get((doc.path ?? '').replace(/\\/g, '/'));
    if (!row || row === doc) return doc;
    const merged: RvDocumentEntry = {
      ...doc, ...row, classification: row.classification ?? doc.classification,
    };
    // plan-506 F15, the same rule as `_liveUserDocuments`: a captured row an
    // extras scan produced knows what the FILE says about its description —
    // absence included — and a manifest row that has not caught up yet must not
    // put the stale cache back over it.
    if (doc.extrasScan === EXTRAS_SCAN_GENERATION) {
      merged.extrasScan = EXTRAS_SCAN_GENERATION;
      if (doc.showcase) merged.showcase = doc.showcase;
      else delete merged.showcase;
      if (doc.documentInfoKept) merged.documentInfoKept = doc.documentInfoKept;
      if (doc.documentInfo) merged.documentInfo = doc.documentInfo;
      else delete merged.documentInfo;
      keepDroppedDocumentInfo(row, merged);
      preserveLongerDocumentInfo(row, merged);
      preserveLongerDocumentInfo(doc, merged);
    }
    return merged;
  });
}

/**
 * Carry the scan-learnt scene-extras cache into a manifest about to be
 * written (plan-506 F13).
 *
 * Copy `documentInfo` and `extrasScan: 2` only from scanned rows with matching
 * stats (mtime within 1 ms). Otherwise clear the marker so the next open
 * reads the changed file. Classification follows the verb and tier rules.
 */
export function foldProjectScanCache(project: RvProject, userDocuments: readonly RvDocumentEntry[]): RvProject {
  const rows = project.documents;
  if (!Array.isArray(rows) || rows.length === 0 || userDocuments.length === 0) return project;
  const captured = new Map(userDocuments.map(d => [documentKeyOf(d), d]));
  let touched = false;
  const documents = rows.map(entry => {
    if (!entry || typeof entry.path !== 'string') return entry;
    const row = entry as unknown as RvDocumentEntry;
    const known = captured.get(documentKeyOf(documentOfEntry(entry)));
    if (!known) return entry;
    // Rescued text belongs to the row, independently of the byte-cache stats.
    const carried: RvDocumentEntry = { ...row };
    if (known.documentInfoKept) carried.documentInfoKept = known.documentInfoKept;
    keepDroppedDocumentInfo(row, carried);
    const keptChanged = JSON.stringify(row.documentInfoKept) !== JSON.stringify(carried.documentInfoKept);
    // The same evidence the pre-filter accepts: an equal digest, or an equal
    // size AND an equal (present) mtime.
    const sameStats = (!!known.sha256 && known.sha256 === row.sha256)
      || (typeof known.sizeBytes === 'number' && known.sizeBytes === row.sizeBytes
        && typeof known.mtimeMs === 'number' && typeof row.mtimeMs === 'number'
        && Math.abs(known.mtimeMs - row.mtimeMs) <= 1);
    if (known.extrasScan === EXTRAS_SCAN_GENERATION && sameStats) {
      if (row.extrasScan === EXTRAS_SCAN_GENERATION
        && showcaseCacheEquals(row.showcase, known.showcase)
        && documentInfoCacheEquals(row.documentInfo, known.documentInfo)
        && sameKeptText(row.documentInfo ?? {}, known.documentInfo ?? {})
        && !keptChanged) return entry;
      const next: RvDocumentEntry = { ...carried, extrasScan: EXTRAS_SCAN_GENERATION };
      if (known.showcase) next.showcase = known.showcase;
      else delete next.showcase;
      if (known.documentInfo) next.documentInfo = known.documentInfo;
      else delete next.documentInfo;
      keepDroppedDocumentInfo(row, next);
      preserveLongerDocumentInfo(row, next);
      preserveLongerDocumentInfo(known, next);
      touched = true;
      return next as unknown as typeof entry;
    }
    if (row.extrasScan === EXTRAS_SCAN_GENERATION && !sameStats) {
      const next: RvDocumentEntry = { ...carried };
      delete next.extrasScan;
      touched = true;
      return next as unknown as typeof entry;
    }
    if (keptChanged) {
      touched = true;
      return carried;
    }
    return entry;
  });
  return touched ? { ...project, documents } : project;
}

/**
 * Same shallow comparison for the document list.
 *
 * The classification is compared by value rather than by reference — a scan
 * that read the same answer out of the file must not look like a change, or the
 * open path would publish twice on every project that has any documents at all.
 *
 * Exported for the snapshot-equality test: every field a publish can change
 * must be compared here, or the change is invisible to `useSyncExternalStore`.
 */
export function sameDocuments(
  a: readonly TieredDocumentEntry[],
  b: readonly TieredDocumentEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.path !== y.path
      || x.tier !== y.tier || x.modifiedAt !== y.modifiedAt
      // The three reference fields (plan-718) are row state like everything
      // above: leaving them out made a `setDocumentConnectRef` publish look
      // like "no change", so the hero chip neither appeared on a drop nor
      // disappeared on a clear until the next unrelated publish.
      || x.connectRef !== y.connectRef
      || x.scriptRef !== y.scriptRef
      || x.knowledgeRef !== y.knowledgeRef
      // plan-776: the saved-thumbnail pointer is row state too — without it a
      // save's new picture never reached the cards until an unrelated change.
      || x.thumbnail !== y.thumbnail
      // The experiment-archive declaration is read from the snapshot when a
      // document opens; a declaration the snapshot never saw is never read.
      || x.experiments !== y.experiments
      || JSON.stringify(x.documentInfoKept) !== JSON.stringify(y.documentInfoKept)
      || protectedSummaryLength(x) !== protectedSummaryLength(y)
      || !sameKeptText(x.documentInfo ?? {}, y.documentInfo ?? {})
      || !showcaseCacheEquals(x.showcase, y.showcase)
      || !classificationEquals(x.classification, y.classification)
      // plan-506 F15: WITH the stamps — a scan that found a newer `updatedAt`
      // or a removed block is a change the snapshot must carry.
      || !documentInfoCacheEquals(x.documentInfo, y.documentInfo)) return false;
  }
  return true;
}
