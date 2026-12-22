// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** The sidecar half of main's adopt verb, shared by both adoption paths. */
import type { ProjectBackend } from './backends/project-backend';
import type { RvProject } from './rv-project-types';
import { isSidecarMigrated, type AdoptSidecarIngestion } from './rv-asset-identity';
import { ingestionFromSidecar, SIDECAR_PATH } from '../library/library-sidecar-ingest';
import { parseSidecar } from '../library/library-sidecar';

/**
 * Read `library/library.json` for the ingestion, tolerating every way it can
 * be absent (§2.4).
 *
 * Three outcomes and they are genuinely different: no file (nothing to do),
 * a parsed file (ingest it), and a file this build cannot parse. The third is
 * the one with a rule attached — **never overwritten, never deleted, always
 * reported** — because a file we cannot read is far more likely to come from
 * a version we do not know than to be garbage, and deleting it would destroy
 * collections we could not even see.
 */
export async function readSidecarForIngestion(
  warnings: () => string[],
  backend: ProjectBackend,
  project: RvProject,
): Promise<{ ingestion: AdoptSidecarIngestion | null; unreadable: boolean }> {
  let text: string | null = null;
  try {
    const bytes = (await backend.readDocument(SIDECAR_PATH))?.bytes ?? null;
    if (bytes) text = new TextDecoder().decode(bytes);
  } catch {
    return { ingestion: null, unreadable: false };   // unreadable BYTES, not a bad shape
  }
  if (text === null) return { ingestion: null, unreadable: false };

  const parsed = parseSidecar(text);
  if (!parsed) {
    const notice =
      `"${SIDECAR_PATH}" was written by a newer version and was left untouched — `
      + 'the collections in it are not shown.';
    const notices = warnings();
    if (!notices.includes(notice)) notices.push(notice);
    console.warn(`[project-store] ${notice}`);
    return { ingestion: null, unreadable: true };
  }
  return { ingestion: ingestionFromSidecar(parsed, project), unreadable: false };
}

/**
 * Delete the sidecar — and only ever AFTER the marker is durable (R1-S3).
 *
 * The order is the whole safety property. Deleting first would open a window
 * in which a crash costs the collections outright: the file gone, the rows
 * never written, the fallback with no source. Deleting second costs at worst
 * a repeat, which the marker makes a no-op.
 */
export async function removeIngestedSidecar(
  project: RvProject | null,
  backend: ProjectBackend,
  sidecar: { ingestion: AdoptSidecarIngestion | null; unreadable: boolean },
): Promise<boolean> {
  if (!sidecar.ingestion || sidecar.unreadable) return false;
  // The marker is read back off the manifest the commit actually produced,
  // not off the delta we hoped to write.
  if (!isSidecarMigrated(project)) return false;
  if (!backend.writable) return false;
  try {
    await backend.deleteDocument(SIDECAR_PATH);
    return true;
  } catch (e) {
    // A sidecar that outlives its ingestion is harmless — the row wins and
    // the next run tries again. Failing the adopt over it would not be.
    console.warn(`[project-store] ${SIDECAR_PATH} could not be removed after ingestion:`, e);
    return false;
  }
}