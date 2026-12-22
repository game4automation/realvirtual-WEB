// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { ProjectBackend } from './backends/project-backend';
import type { RvDocumentEntry } from './rv-project-types';
import {
  reconcileSceneExtrasCache,
  sceneExtrasOfGlbBlob,
  type DocumentStat,
} from './rv-project-documents';


/**
 * Bring the classification cache back in line with the files (§2.5).
 *
 * Runs on open, behind the `(size, mtime, sha)` pre-filter — a project whose
 * hundred documents are unchanged performs zero GLB reads, which is the only
 * reason this can sit in the open path at all. A bundled backend returns no
 * stats and is therefore skipped entirely: read-only bytes cannot drift from
 * the manifest that describes them.
 *
 * The result is **not** written back here. Persisting it belongs to the next
 * normal manifest write, so opening a project stays a read.
 */
export async function scanSceneExtras(
  backend: ProjectBackend,
  documents: readonly RvDocumentEntry[],
  source?: Parameters<typeof reconcileSceneExtrasCache>[1],
): Promise<RvDocumentEntry[]> {
  if (documents.length === 0) return [...documents];
  let stats: readonly DocumentStat[] = [];
  try {
    stats = source?.stats ?? await backend.statDocuments();
  } catch {
    return [...documents];
  }
  if (stats.length === 0) return [...documents];

  try {
    // ONE header-only read per changed document for BOTH cached blocks —
    // Classification and DocumentInfo (plan-506 risk 5.2). A second scan per
    // key would double the blob reads of every open.
    const scanned = await reconcileSceneExtrasCache(documents, {
      stats,
      readExtras: source?.readExtras ?? (path => readSceneExtras(backend, path)),
    });
    return scanned.documents;
  } catch {
    return [...documents];
  }
}

export async function readSceneExtras(backend: ProjectBackend, path: string) {
  // LAZY FIRST (plan-751). `sceneExtrasOfGlbBlob` reads 20 bytes plus
  // the glTF JSON chunk and slices for exactly that — but a slice can
  // only stay cheap if what it slices is still a handle. Going through
  // `readDocumentUrl` means `fetch(url).blob()`, which materialises the
  // whole file first and hands the slice something it has already paid
  // for. On a folder project that is every byte of every GLB on every
  // open; over a network share it is the open.
  const lazy = await backend.readDocumentBlob?.(path);
  if (lazy) return await sceneExtrasOfGlbBlob(lazy);

  // Backends that cannot do better (bytes already in memory, or remote
  // behind a URL) keep the original path — see `readDocumentBlob`.
  const resolved = await backend.readDocumentUrl(path);
  if (!resolved) return null;
  try {
    const blob = await (await fetch(resolved.url)).blob();
    return await sceneExtrasOfGlbBlob(blob);
  } finally {
    resolved.release();
  }
}
