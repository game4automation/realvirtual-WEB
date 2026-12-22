// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { manifestContentEquals } from './rv-manifest-content';
import { foldProjectScanCache } from './rv-project-document-cache';
import { documentObservation } from './rv-project-hash-memo';
import type { DocumentStat } from './rv-project-documents';
import type { RvDocumentEntry, RvProject } from './rv-project-types';
import { hashMemoSource } from './rv-project-hash-memo';

export async function attachFolderManifestMemo(
  dir: FileSystemDirectoryHandle, original: RvProject | null, candidate: RvProject,
  scanned: readonly RvDocumentEntry[] = [],
): Promise<RvProject> {
  return attachManifestMemo(original, candidate, await hashMemoSource(dir), async path => {
    const parts = path.replace(/\\/g, '/').split('/');
    const name = parts.pop()!;
    let parent = dir;
    for (const part of parts) parent = await parent.getDirectoryHandle(part);
    const file = await (await parent.getFileHandle(name)).getFile();
    return { path, size: file.size, mtime: file.lastModified };
  }, scanned);
}

/** One attachment gate for every writer. Call again on each fresh CAS original. */
export async function attachManifestMemo(
  original: RvProject | null, candidate: RvProject,
  source: string, statOf: (path: string) => Promise<DocumentStat | null>,
  scanned: readonly RvDocumentEntry[] = [],
): Promise<RvProject> {
  if (!original || manifestContentEquals(original, candidate) || original.id !== candidate.id
    || !Array.isArray(candidate.documents) || candidate.documents.length === 0) return candidate;
  const before = new Map((original.documents ?? []).map(row => [row.id, row]));
  const captures = new Map(scanned.map(row => [row.id, row]));
  const documents: RvDocumentEntry[] = [];
  for (const row of candidate.documents ?? []) {
    const old = before.get(row.id);
    if (!old || old.path.replace(/\\/g, '/') !== row.path.replace(/\\/g, '/')) { documents.push(row); continue; }
    const observation = documentObservation(source, original.id, old);
    const capture = observation ? captures.get(row.id) ?? observation.scanned : undefined;
    const evidence = observation?.stat ?? (capture ? {
      path: capture.path, size: capture.sizeBytes!, mtime: capture.mtimeMs,
    } : undefined);
    if (!evidence || evidence.path.replace(/\\/g, '/') !== row.path.replace(/\\/g, '/')
      || !Number.isFinite(evidence.size) || !Number.isFinite(evidence.mtime)) { documents.push(row); continue; }
    // Explicitly changed metadata must agree with the observation. A fresh CAS row
    // with different metadata has already failed documentObservation's basis guard.
    if (['sizeBytes', 'mtimeMs', 'sha256'].some(key => {
      const field = key as 'sizeBytes' | 'mtimeMs' | 'sha256';
      const observed = field === 'sizeBytes' ? evidence.size : field === 'mtimeMs' ? evidence.mtime : observation?.sha256;
      return row[field] !== old[field] && row[field] !== observed;
    })) { documents.push(row); continue; }
    const current = await statOf(row.path).catch(() => null);
    if (!current || current.size !== evidence.size || current.mtime !== evidence.mtime) { documents.push(row); continue; }
    const next: RvDocumentEntry = { ...row };
    if (observation) {
      next.sizeBytes ??= evidence.size;
      next.mtimeMs ??= evidence.mtime;
      if (!next.sha256 && observation.sha256) next.sha256 = observation.sha256;
    }
    // A verb's explicit text/history/classification edit wins over the open-time scan.
    const untouched = ['documentInfo', 'documentInfoKept', 'classification', 'extrasScan'].every(
      key => JSON.stringify(row[key]) === JSON.stringify(old[key]));
    const safeCapture = capture && capture.path === row.path && untouched
      && capture.sizeBytes === current.size && capture.mtimeMs === current.mtime;
    const folded = safeCapture ? foldProjectScanCache({ ...candidate, documents: [next] }, [capture]) : null;
    documents.push(folded?.documents?.[0] ?? next);
  }
  return { ...candidate, documents };
}

/** Only pure manifest recipes run here; document I/O is done before entering the CAS recipe. */
export async function mutateManifest(
  original: RvProject | null,
  apply: (current: RvProject | null) => RvProject | Promise<RvProject>,
  migrate: (current: RvProject | null) => Promise<RvProject | null>,
): Promise<RvProject> {
  const intended = await apply(original ? structuredClone(original) : null);
  if (!original || manifestContentEquals(original, intended)) return original ?? intended;
  const migrated = await migrate(structuredClone(original));
  if (!migrated || manifestContentEquals(original, migrated)) return intended;
  // Re-evaluate the pure recipe after migration so a first-save removal sees
  // converted entries. No document writes, notifications or other external effects
  // belong to a recipe (the same requirement as a CAS retry).
  return apply(migrated);
}
