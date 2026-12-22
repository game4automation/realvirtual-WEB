// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Strict, atomic draft recovery storage (plan-2401 Phase 0).
 *
 * Kept out of `rv-document-drafts.ts` on purpose: that module is on the startup
 * path, this one is only needed by the editor's recovery dialog.
 */

import { idbRequest, idbTxDone } from '../persistence/rv-idb-utils';
import { isSessionOnly } from '../rv-session-policy';
import {
  DRAFT_STORE_FRAMES,
  DRAFT_STORE_SHELF,
  draftKeyOf,
  forgetSessionDraft,
  openDraftDb,
  type RvDocumentDraft,
  type RvDraftFrameKey,
} from './rv-document-drafts';

/** Compare the persisted revision and ordered op identities offered for recovery. */
export function documentDraftMatchesExpected(
  current: RvDocumentDraft | undefined,
  expected: RvDocumentDraft | undefined,
): boolean {
  return !!current && !!expected
    && current.key === expected.key
    && current.savedAt === expected.savedAt
    && current.ops.length === expected.ops.length
    && current.ops.every((op, i) => op.id === expected.ops[i].id);
}

const CHANGED_DRAFT = 'The draft was changed in another tab - nothing was deleted. Cancel to keep it.';

/**
 * Discard a recovered stack atomically, rejecting unless the delete commits.
 * `clearDocumentDraft` cannot do this: it swallows storage errors and deletes
 * one frame at a time, so a failed stack discard could leave only some frames.
 * With expected records, a replacement or missing frame aborts the whole discard.
 */
export async function clearDocumentDraftFramesStrict(
  frames: readonly RvDraftFrameKey[],
  expected?: readonly RvDocumentDraft[],
): Promise<void> {
  if (frames.length === 0 || isSessionOnly()) return;
  const db = await openDraftDb();
  try {
    const tx = db.transaction(DRAFT_STORE_FRAMES, 'readwrite');
    const store = tx.objectStore(DRAFT_STORE_FRAMES);
    const done = idbTxDone(tx);
    try {
      if (expected) {
        const byKey = new Map(expected.map((record) => [record.key, record]));
        // Queue every read before deciding whether ANY delete is safe.
        const current = await Promise.all(frames.map((frame) => idbRequest(
          store.get(draftKeyOf(frame)) as IDBRequest<RvDocumentDraft | undefined>,
        )));
        if (current.some((record, i) => !documentDraftMatchesExpected(
          record, byKey.get(draftKeyOf(frames[i])),
        ))) throw new Error(CHANGED_DRAFT);
      }
      for (const frame of frames) store.delete(draftKeyOf(frame));
    } catch (e) {
      // A request that throws synchronously does not abort the transaction:
      // the deletes queued so far would still commit. Abort so none do.
      try { tx.abort(); } catch { /* already finished */ }
      done.catch(() => {});
      throw e;
    }
    await done;
  } finally {
    db.close();
  }
  // A failed transaction keeps both the records and this session's claims.
  for (const frame of frames) forgetSessionDraft(frame);
}

/** Return the exact unshelved record without replacing another tab's work. */
export async function restoreShelvedDocumentDraftStrict(record: RvDocumentDraft): Promise<void> {
  if (isSessionOnly()) return;
  const db = await openDraftDb();
  try {
    const tx = db.transaction(DRAFT_STORE_SHELF, 'readwrite');
    const store = tx.objectStore(DRAFT_STORE_SHELF);
    const done = idbTxDone(tx);
    try {
      const current = await idbRequest(
        store.get(record.shell.id) as IDBRequest<RvDocumentDraft | undefined>,
      );
      if (current !== undefined) {
        console.warn('[rv-document-drafts] shelf record already exists; the recovered record was not put back');
      } else {
        store.put(record, record.shell.id);
      }
    } catch (e) {
      try { tx.abort(); } catch { /* already finished */ }
      done.catch(() => {});
      throw e;
    }
    await done;
  } finally {
    db.close();
  }
}
