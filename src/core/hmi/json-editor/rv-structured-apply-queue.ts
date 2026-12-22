// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { subscribeStructuredDraftDocumentRelease } from './RvStructuredField';

// Transactions from separate fields must never become nested document transactions.
interface ApplyJob { run(check: () => void): Promise<void>; resolve(): void; reject(error: unknown): void }
interface ApplyQueue { released: boolean; pending: ApplyJob[]; active?: ApplyJob; unwatch(): void }
const applyQueues = new WeakMap<object, ApplyQueue>();

/** Test seam: all active and waiting jobs retained for this document. */
export function structuredApplyQueueCount(document: object): number {
  const queue = applyQueues.get(document);
  return queue ? queue.pending.length + (queue.active ? 1 : 0) : 0;
}

export function enqueueApply(document: object, run: ApplyJob['run']): Promise<void> {
  let queue = applyQueues.get(document);
  if (!queue) {
    const created: ApplyQueue = { released: false, pending: [], unwatch: () => {} };
    queue = created;
    applyQueues.set(document, created);
    created.unwatch = subscribeStructuredDraftDocumentRelease(document, () => {
      created.released = true;
      applyQueues.delete(document);
      const error = new Error('The original document was released.');
      created.active?.reject(error);
      for (const job of created.pending) job.reject(error);
      created.active = undefined;
      created.pending.length = 0;
      created.unwatch();
    });
  }
  const current = queue;
  const check = () => { if (current.released) throw new Error('The original document was released.'); };
  const advance = () => {
    if (current.released || current.active) return;
    const job = current.pending.shift();
    if (!job) { applyQueues.delete(document); current.unwatch(); return; }
    current.active = job;
    const finish = (ok: boolean, error?: unknown) => {
      if (current.released) return;
      current.active = undefined;
      if (ok) job.resolve(); else job.reject(error);
      advance();
    };
    // A never-settling commit blocks until document release or departure, without a timeout.
    try { void job.run(check).then(() => finish(true), error => finish(false, error)); }
    catch (error) { finish(false, error); }
  };
  return new Promise<void>((resolve, reject) => {
    if (current.released) { reject(new Error('The original document was released.')); return; }
    current.pending.push({ run, resolve, reject });
    advance();
  });
}

