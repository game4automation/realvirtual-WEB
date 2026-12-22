// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-lock — the document lock vocabulary (plan-462 B3; `replace` from
 * plan-527, ported for plan-764).
 *
 * Lifted out of `rv-asset-document.ts` unchanged, so the SCENE lineage
 * (`SceneStore`) can refuse mutations with the very same error class and
 * sentences while a document is being replaced from outside — without pulling
 * the editor document's executor graph into the scene store's runtime imports.
 * `rv-asset-document.ts` re-exports every name, so existing imports keep working
 * and `instanceof DocumentLockedError` holds across both lineages.
 */

/**
 * What a lock is being held FOR. All kinds exclude each other, and each
 * excludes a second holder of the same kind — see {@link AssetDocument.tryLock}.
 *
 * `replace` (plan-527) is held while the document's FILE is being replaced from
 * outside (`rv-document-replace`): fetch, full parse, compare-and-swap write,
 * reload.
 * Like `test-run` it refuses every mutation (edit, undo, redo, rename, save
 * marking), because whatever is applied in that window lands on a document that
 * is about to be swapped for the new bytes and would be lost without a word.
 *
 * `editor-return` (plan-2624) is held by the planner's document while a return from
 * the bound editor has failed and is still pending: the editor's work is kept
 * beside the document and is given to it again with the next save or load. Until
 * that succeeds every mutation, save and load is refused, because it would act on
 * a document that does not hold the editor's work yet.
 */
export type DocumentLockKind = 'test-run' | 'save' | 'replace' | 'editor-return';

/** The receipt {@link AssetDocument.tryLock} hands out. Opaque on purpose. */
export interface DocumentLockToken {
  readonly kind: DocumentLockKind;
  readonly token: symbol;
  readonly generation: number;
}

/** What a caller may know about a lock it does not hold. */
export interface DocumentLockOwner {
  readonly kind: DocumentLockKind;
  readonly startedAt: number;
}

/** The machine-readable code every refusal carries. */
export const ERR_DOCUMENT_LOCKED = 'ERR_DOCUMENT_LOCKED';

/**
 * A mutation was refused because something else owns the document.
 *
 * Thrown, not returned, and never swallowed: the whole point of plan-462 B3 is
 * that an edit made during a test run stops being accepted-then-silently-lost.
 * An MCP tool turns it into its JSON envelope, the UI into a toast; both read
 * {@link code}.
 */
export class DocumentLockedError extends Error {
  readonly code = ERR_DOCUMENT_LOCKED;

  constructor(readonly owner: DocumentLockOwner, message: string) {
    super(message);
    this.name = 'DocumentLockedError';
  }
}

/** The operator-facing half of a refusal — one sentence per owner kind. */
export function documentLockedMessage(owner: DocumentLockOwner, what: string): string {
  if (owner.kind === 'replace') {
    return `${what} was refused: this document is being replaced from outside (a new version `
      + 'is being written and reloaded). An edit accepted now would be applied to the version '
      + 'that is about to be replaced and lost. Wait for the replace to finish, then repeat the edit.';
  }
  if (owner.kind === 'editor-return') {
    return `${what} was refused: the return from the editor failed, and the scene has not taken the `
      + 'editor\'s work back yet. The work is kept and is given to the scene again with the next save '
      + 'or when a document is opened. Try again.';
  }
  if (owner.kind === 'test-run') {
    return `${what} was refused: a test run is active (in-place test session). The test session `
      + 'freezes the document history at start and puts it back verbatim on stop, so an edit '
      + 'accepted now would be discarded together with the test scene. Stop the test run first, '
      + 'then repeat the edit.';
  }
  return `${what} was refused: this document is being saved. Wait for the save to finish, then `
    + 'repeat the operation.';
}

/**
 * plan-2624 (R2): the module that records a return from the editor could not be
 * loaded, so the return stays owed and the document locked (`editor-return`).
 * Shown with the Problems store alone: it is in the viewer's start bundle, while
 * any other route to a message would need a further chunk next to the one that
 * just failed. Never throws.
 */
export function reportEditorReturnNotTaken(error: unknown): void {
  console.error('[scene-store] Return from editor: the scene could not take the document back.', error);
  const id = 'editor-return:record';
  const detail = `A part of the application could not be loaded (${error instanceof Error ? error.message : String(error)}). `
    + 'The editor\'s work is kept; it is given to the scene again with the next save or when a document is opened.';
  void import('../hmi/problems-store').then((problems) => {
    problems.reportProblem({ id, code: 'editor-return', severity: 'error', title: 'Return from editor failed', detail });
    problems.announceProblems({ key: id, message: `Return from editor failed: ${detail}`, code: 'editor-return' });
  }).catch(() => {});
}
/** plan-2343 T2: Descend loads the child (parent refuses), Back drops it (child refuses). */
export type DocumentTransitionReason = 'descend' | 'back';

/** A mutation refused while the document switches frames. */
export class RvDocumentTransitionError extends Error {
  readonly code = 'ERR_DOCUMENT_IN_TRANSITION';
  constructor(readonly reason: DocumentTransitionReason, what: string) {
    super(`${what} was refused: ${reason === 'descend' ? 'Opening the child' : 'Returning to the parent'} asset — try again in a moment.`);
    this.name = 'RvDocumentTransitionError';
  }
}
