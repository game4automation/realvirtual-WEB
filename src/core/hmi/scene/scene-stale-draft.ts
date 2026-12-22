// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-stale-draft — may a document's draft resume, or was it made on an older
 * file? (plan-546)
 *
 * Moved out of `scene-store.ts` (plan-2492 Phase 2 step 2, the file was at its
 * size limit). The rule is unchanged; what the store did to its own state on
 * the two outcomes is now done by the caller from the verdict.
 */

import { getProjectStore } from '../../project/project-store';

/** A resolved project asset, with the revision of the read (plan-546). */
type ResolvedAssetSource = NonNullable<
  Awaited<ReturnType<ReturnType<typeof getProjectStore>['resolveAssetSource']>>
>;

/** What {@link decideDocumentDraft} answers. */
export type DocumentDraftVerdict =
  /** Resume the draft. `fileRevision` is set when the stamp matched the file: note it. */
  | { kind: 'resume'; fileRevision?: string }
  /** The draft was moved aside; load the already-resolved file `source`. */
  | { kind: 'set-aside'; source: ResolvedAssetSource };

/**
 * Is a draft with this pointer older than the file `revision`?
 *
 * Stamped (`baseSha`): a plain comparison. Legacy (no stamp): stale only when
 * the row knows the file's `mtimeMs` and the draft was written before it;
 * anything unparsable resumes (AC 3).
 */
export function isDraftStale(
  body: { baseSha?: string; updatedAt?: string },
  mtimeMs: number | undefined,
  revision: string,
): boolean {
  if (body.baseSha) return body.baseSha.toLowerCase() !== revision.toLowerCase();
  const written = Date.parse(body.updatedAt ?? '');
  return typeof mtimeMs === 'number'
    && Number.isFinite(mtimeMs)
    && Number.isFinite(written)
    && written < mtimeMs;
}

/**
 * May this document draft resume, or was it made on an older file?
 *
 * The FILE is resolved first and its revision — what the backend hashed for
 * this read — decides (AC 2/3). Every answer that cannot be sure resumes the
 * draft as before: an unreadable file or a source without a revision (AC 8,
 * AC 12), a matching stamp (AC 7, which also hands the revision back so a later
 * Save is a real compare-and-swap), and a move that lost a race (AC 15).
 *
 * Stale: the draft is moved, compare-and-swap on its sha, to
 * `draft/~stale/<documentId>/<sha12>` — never deleted — and the caller loads
 * the already-resolved file. The notice is reported after the load by the
 * store (`_reportStaleDraftNotice`).
 *
 * @param mtimeMs  the file's modification time as the document row knows it.
 */
export async function decideDocumentDraft(args: {
  slot: string;
  body: { revision: string; baseSha?: string; updatedAt?: string };
  documentId: string;
  relPath: string;
  mtimeMs: number | undefined;
  current?: () => boolean;
}): Promise<DocumentDraftVerdict> {
  const { slot, body, documentId, relPath } = args;
  let source: ResolvedAssetSource | null = null;
  try {
    source = await getProjectStore().resolveAssetSource(relPath);
  } catch {
    source = null;
  }
  const resume = (fileRevision?: string): DocumentDraftVerdict => {
    if (source?.kind === 'url') source.release();
    return { kind: 'resume', ...(fileRevision ? { fileRevision } : {}) };
  };
  if (args.current && !args.current()) return resume();
  const revision = source?.revision;
  if (!source || !revision) return resume();

  if (!isDraftStale(body, args.mtimeMs, revision)) return resume(revision);

  let moved: string;
  try {
    const io = await import('./rv-scene-glb-io');
    if (args.current && !args.current()) return resume();
    moved = io.moveSceneGlbBody(
      slot,
      io.setAsideSlotFor(documentId, body.revision),
      body.revision,
      { movedAt: new Date().toISOString() },
    );
  } catch {
    // An IO without the move (an older module, a test double) cannot set
    // anything aside, and a draft that cannot be kept must not be hidden.
    return resume();
  }
  if (moved !== 'moved' && moved !== 'same') return resume();
  return { kind: 'set-aside', source };
}

/** Withdraw the previous project's offers before resetting its open intent. */
export async function resetForProjectSwitch(state: { intent: 'explicit' | 'resume' }, current: () => boolean = () => true): Promise<void> {
  const live = await import('./rv-scene-live-sync');
  if (!current()) return;
  live.clearForeignEditorDraftNotices();
  state.intent = 'resume';
}

/**
 * Report or clear the restored-draft notice after an open. Read the current
 * state after importing: a later open may already own the screen.
 * Writable projects use their ordinary Unsaved indicator instead.
 */
export async function reportDraftRestoredNotice(read: () => {
  draftBacked: boolean; draftStamp?: string; documentId?: string; name?: string; readOnly: boolean;
}, current: () => boolean = () => true): Promise<void> {
  try {
    const [live, storage] = await Promise.all([
      import('./rv-scene-live-sync'), import('./rv-scene-storage'),
    ]);
    if (!current()) return;
    const { draftBacked, draftStamp, documentId, name, readOnly } = read();
    if (!draftBacked || !documentId || !readOnly) {
      live.clearDraftRestoredNotice();
      return;
    }
    live.reportDraftRestored(documentId, name || documentId, storage.getDraftScope(), draftStamp);
  } catch {
    // A notice that cannot be shown loses nothing: the card still says "Unsaved".
  }
}
