// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-admission — the transaction record of an `RvDocument` and the FIFO
 * admission of its top-level transactions (plan-2596 phase 1).
 *
 * Split out of `rv-document.ts` (file-size limit); the document owns the state
 * machine, this module owns the vocabulary:
 *
 * - {@link RvTxnRecord}: the ONE transaction a document holds at a time. Ops and
 *   detached failures are attributed to it when they are QUEUED, never when their
 *   slot happens to run.
 * - {@link RvAdmissionQueue}: top-level callers that found the document held (a
 *   transaction still settling, or callers queued before them). The document
 *   itself opens the head ticket's transaction once the previous one settled and
 *   only then resolves the ticket, so check and reservation are one step.
 * - The two named refusals: {@link RvTransactionOverlapError} (a synchronous
 *   `beginTransaction` at depth 0 while the document is held) and
 *   {@link RvDocumentDisposedError} (queued admissions and waiters of a disposed
 *   document).
 */

import type { RvOp, RvOpMeta } from './rv-unified-ops';

/** The coalesce option a record carries (structurally `RvCoalesceOptions`). */
interface RvTxnCoalesce { key: string; windowMs?: number }

/** One transaction of a document: collecting, or ended and waiting for its commit/rollback slot. */
export interface RvTxnRecord {
  readonly label: string;
  /** Ops recorded into it (attributed when they were queued). */
  readonly ops: RvOp[];
  /** First failure of a tracked detached op of THIS transaction (plan-590 / 2596). */
  error: unknown;
  /** Meta of the transaction (first journal id wins, plan-590). */
  meta: RvOpMeta | null;
  /** Hooks to run before it rolls back (plan-590). */
  readonly beforeRollback: Array<() => void>;
  /** Publications owned by it, run after it settled (dispose empties them). */
  afterCommit: Array<() => void>;
  /** Coalesce option of the outermost caller (plan-621). */
  coalesce: RvTxnCoalesce | null;
}

export function newTxnRecord(label: string): RvTxnRecord {
  return { label, ops: [], error: null, meta: null, beforeRollback: [], afterCommit: [], coalesce: null };
}

/**
 * A queued op whose failure may poison its transaction: set for EVERY queued op,
 * marked `tracked` by `trackDetached`. `rec` is the transaction that collected when
 * the op was queued, or null for none — "no transaction" is an attribution too, so
 * a transaction opened later (a busy subscriber) is never poisoned by it. The slot
 * that fails writes the error into `rec` itself, so the commit slot behind it sees
 * it before it decides (a `.catch` handler would run one tick too late). Promises
 * derived from the op keep the slot (`RvDocument.keepAttribution`).
 */
export interface RvDetachSlot {
  readonly rec: RvTxnRecord | null;
  tracked: boolean;
  benign?: (e: unknown) => boolean;
}

/** A synchronous top-level `beginTransaction` (or frame switch) while another transaction holds the document. */
export class RvTransactionOverlapError extends Error {
  readonly code = 'ERR_TRANSACTION_OVERLAP';
  constructor(readonly what: string, readonly heldBy: string) {
    super(`${what} was refused: the transaction "${heldBy}" still holds this document (settling or waiting for its turn). `
      + 'withTransaction waits for its turn instead.');
    this.name = 'RvTransactionOverlapError';
  }
}

/** A transaction that waited for admission (or a `whenNoTransaction` waiter) on a document that was disposed. */
export class RvDocumentDisposedError extends Error {
  readonly code = 'ERR_DOCUMENT_DISPOSED';
  constructor(readonly documentName: string) {
    super(`The document "${documentName}" was closed; the waiting edit was not applied.`);
    this.name = 'RvDocumentDisposedError';
  }
}

/** One caller waiting for admission. */
export interface RvAdmissionTicket<O, T> {
  readonly label: string;
  readonly opts: O;
  resolve(token: T): void;
  reject(error: unknown): void;
}

/** FIFO of top-level transactions waiting for their turn. Lives outside the op queue. */
export class RvAdmissionQueue<O, T> {
  private _tickets: Array<RvAdmissionTicket<O, T>> = [];

  get length(): number { return this._tickets.length; }

  /** Label of the oldest waiting ticket, null when none waits. */
  get headLabel(): string | null { return this._tickets[0]?.label ?? null; }

  /**
   * Queue a ticket; resolves with the token of the transaction the document opened
   * for it. `refused` rejects at once (disposed document). An aborted `signal`
   * withdraws a ticket that is still waiting and rejects with the signal's reason.
   */
  wait(label: string, opts: O, signal?: AbortSignal, refused?: Error | null): Promise<T> {
    if (refused) return Promise.reject(refused);
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const withdraw = (): void => {
        const at = this._tickets.indexOf(ticket);
        if (at < 0) return;
        this._tickets.splice(at, 1);
        reject(signal!.reason);
      };
      const ticket: RvAdmissionTicket<O, T> = {
        label, opts,
        resolve: (token) => { signal?.removeEventListener('abort', withdraw); resolve(token); },
        reject: (error) => { signal?.removeEventListener('abort', withdraw); reject(error); },
      };
      signal?.addEventListener('abort', withdraw, { once: true });
      this._tickets.push(ticket);
    });
  }

  /** Take the oldest ticket (the caller opens its transaction or rejects it). */
  next(): RvAdmissionTicket<O, T> | undefined { return this._tickets.shift(); }

  /** Reject every waiting ticket (dispose). */
  rejectAll(error: Error): void {
    for (const ticket of this._tickets.splice(0)) ticket.reject(error);
  }
}
