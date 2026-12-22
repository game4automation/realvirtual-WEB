// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { checkProjectOpen } from './project-store-open-owner';
import { owns, type DocumentOpenContext } from '../engine/rv-document-open';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { callStoredHandle, connectFolderOf, projectHandleKey, putHandle, StoredHandleTimeoutError } from '../engine/rv-local-filesystem';
import { recordLinkedProject } from './rv-project-linked';
import { canonicalNameOf, type RvProject } from './rv-project-types';
import { WORKSPACE_DEFAULT_PROJECT_ID } from './rv-workspace-default';

/** localStorage pointer to the project to restore on next boot. */
export const LS_KEY_LAST_PROJECT = 'rv-project/last';

/**
 * The restore target recorded for the next boot (plan-2331 B11), or null.
 *
 * Two spellings live under the one key: a bare project id — what every build
 * before B11 wrote — is a FOLDER target,
 * read exactly as before; `{"backend":"bundled","projectId":…}` is a bundled
 * project of the registry. A `bundled` target is resolved against the registry
 * only, a folder target never against it.
 */
export function parseLastProjectTarget(raw: string | null): LastProjectTarget | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as { backend?: unknown; projectId?: unknown; connectFolderId?: unknown };
      if (typeof parsed.projectId !== 'string' || parsed.projectId === '') return null;
      if (parsed.backend === 'folder' && typeof parsed.connectFolderId === 'string' && parsed.connectFolderId) {
        // plan-2394: a folder CONNECT manages, reopened through CONNECT's list by its link id.
        return { backend: 'folder', projectId: parsed.projectId, connectFolderId: parsed.connectFolderId };
      }
      // The browser fallback has one stable id; other browser targets remain unknown (§4).
      if (parsed.backend === 'bundled' || parsed.backend === 'folder'
        || (parsed.backend === 'browser' && parsed.projectId === WORKSPACE_DEFAULT_PROJECT_ID)) {
        return { backend: parsed.backend, projectId: parsed.projectId };
      }
      return null;
    } catch {
      return null;
    }
  }
  return { backend: 'folder', projectId: value };
}

/** Where the next boot should go back to (plan-2331 B11). */
export interface LastProjectTarget {
  backend: 'folder' | 'bundled' | 'browser';
  projectId: string;
  /**
   * plan-2394: set when the folder is a CONNECT link (`lpf_…`). Optional and additive: an older
   * build reads the target as a plain folder target whose handle it does not find, i.e. no
   * restore, which is the safe answer.
   */
  connectFolderId?: string;
}

export function readLastProjectTarget(): LastProjectTarget | null {
  try {
    return parseLastProjectTarget(readLocalStorage(LS_KEY_LAST_PROJECT));
  } catch {
    return null;   // private mode
  }
}

/** Probe only the first manifest lookup; content reads and hydration retain their normal waits. */
export async function probeResumeManifest(dir: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await callStoredHandle(dir, 'getFileHandle(project.json)', () => dir.getFileHandle('project.json'));
    return true;
  } catch (error) {
    // A settled error still takes the normal reader's backup / named-error path.
    return !(error instanceof StoredHandleTimeoutError);
  }
}

/**
 * Record an opened folder project as the next boot's target. A CONNECT folder is reopened
 * through CONNECT's list by link id (plan-2394): no IDB handle, no linked row. A browser folder
 * stores its handle first (storeHandle, a deliberate open) and its display row after it: a
 * row without a reopenable handle would be a dashboard entry that does nothing (§4.5).
 */
export async function recordOpenedFolderProject(
  dir: FileSystemDirectoryHandle, project: RvProject, storeHandle: boolean, openContext?: DocumentOpenContext,
): Promise<void> {
  checkProjectOpen(openContext);
  const connect = connectFolderOf(dir);
  if (connect) {
    checkProjectOpen(openContext);
    writeLocalStorage(LS_KEY_LAST_PROJECT, connect.ops.lastProjectTarget(project.id));
    return;
  }
  writeLocalStorage(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'folder', projectId: project.id }));
  if (storeHandle) {
    try { await putHandle(dir, projectHandleKey(project.id), openContext ? () => owns(openContext) : undefined); } catch { /* non-fatal */ }
  }
  checkProjectOpen(openContext);
  recordLinkedProject({
    id: project.id,
    name: project.name,
    kind: project.kind ?? null,
    slug: project.canonicalName || canonicalNameOf(project.name),
    folderName: dir.name,
    opened: true,
  });
}
