// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-autosave-failure — what a failed draft autosave tells the user.
 *
 * Moved out of `scene-store.ts` unchanged (plan-2492 Phase 2 step 2, the file
 * was at its size limit); loaded only for refused saves and failed autosaves.
 *
 * A failed compare-and-swap is a **conflict**, not a retry: another tab wrote
 * the same slot, and overwriting it is the data loss §2.8 exists to prevent. It
 * is surfaced and the autosave stands down until the user acts.
 *
 * Any OTHER failure is surfaced too (plan-422 F2). It used to end in a
 * `console.error` and nowhere else, which made the worst case of all the
 * quietest one: a bake that refuses the file writes no draft body, so the whole
 * session's unsaved work is gone at the next reload while the interface shows
 * nothing at all.
 */

import { reportAutosaveError, reportSceneConflict, reportSceneMovedToDocument } from './rv-scene-live-sync';
import type { ProjectBackend } from '../../project/backends/project-backend';
import { isSessionOnly } from '../../rv-session-policy';

/**
 * Report the failure `e` of an autosave into `slot`.
 *
 * @param name     the workspace's name, for the notice.
 * @param savedId  the saved scene the workspace is anchored to, if any.
 * @param getBackend  the current project backend, read only for a non-alias conflict.
 */
export async function reportAutosaveFailure(
  e: unknown,
  slot: string,
  name: string,
  savedId: string | undefined,
  getBackend: () => ProjectBackend | null,
  draftScope: string | null = null,
  documentId?: string,
): Promise<void> {
  if (isSessionOnly()) return; // nothing is written, so nothing can fail (plan-2852 P1b A)
  if (await reportSaveRefusal(e, slot, name, savedId, getBackend, draftScope, documentId) !== null) return;
  console.error('[scene-store] autosave failed:', e);
  const message = e instanceof Error ? e.message : String(e);
  reportAutosaveError(slot, message, draftScope);
  // LOP #777: a failed autosave bake is unpersisted work; it must be visible in Problems, not only in the
  // sync status (a bake against a foreign viewer tree used to vanish without any entry).
  const { reportProblem } = await import('../problems-store');
  reportProblem({ id: `scene-autosave-failed:${slot}`, code: 'scene-autosave-failed', severity: 'error',
    title: `"${name}" could not be saved automatically`,
    detail: `Unsaved changes are still open in this tab — save the document before closing it. (${message})` });
}

export function sceneSubject(scope: string | null, documentId: string | undefined, slot: string): string {
  return (scope ?? '-') + '/' + (documentId ?? slot);
}

/** The migration check can refuse a manual save before it attempts a write. */
export function reportMovedScene(name: string, scope: string | null, documentId: string | undefined, slot: string): void {
  reportSceneMovedToDocument(name, sceneSubject(scope, documentId, slot));
}

/** True for a move, false for a conflict, null for an unrelated error. */
export async function reportSaveRefusal(
  e: unknown, slot: string, name: string, savedId: string | undefined,
  getBackend: () => ProjectBackend | null, draftScope: string | null,
  documentId?: string, manual = false,
): Promise<boolean | null> {
  const { SceneRevisionConflictError } = await import('../../project/rv-scene-record');
  if (!(e instanceof SceneRevisionConflictError)) return null;

  // ── The migration weiche (plan-716 §2.4, R1-S4) ──────────────────
  // A refused write whose scene id now has an ALIAS is not a conflict:
  // the bytes were not changed by anyone, the identity was. Telling the
  // user to "save under a new name" — the conflict copy — would leave
  // them with a duplicate and no way to tell which one the migration
  // kept. Asked before the conflict branch because both are true at once
  // and only this one is actionable.
  const { hasDocumentAlias } = await import('../../project/rv-doc-alias');
  const subject = sceneSubject(draftScope, documentId, slot);
  if (hasDocumentAlias(savedId) || (manual && hasDocumentAlias(documentId))) {
    reportSceneMovedToDocument(name, subject);
    return true;
  }
  const { connectFolderOf } = await import('../../engine/rv-local-filesystem');
  const backend = getBackend();
  const message = connectFolderOf((backend as { directory?: unknown } | null)?.directory)?.ops.saveFailure(e);
  reportSceneConflict(name, message, subject);
  return false;
}
