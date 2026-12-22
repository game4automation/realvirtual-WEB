// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-history-recompose — undo/redo ACROSS the projection seam
 * (plan-711, ordering fixed by plan-2343): the history moves silently first,
 * the tree is rebuilt from the moved log, then the change is announced. Split
 * from v-document-projection.ts so the start path does not carry it: only
 * the bound editor reaches it, through a dynamic import in AssetDocument.
 */

import type { RvDocument } from './rv-document';
import type { RvOp } from './rv-unified-ops';
import {
  isSupersededReload, opsAfterLastMarker, projectedOps, reloadAndReplayLocked,
  type RvRecomposeReloadContext, type RvReloadOutcome,
} from './rv-document-projection';
import { reportProblem } from '../hmi/problems-store';
/** Why an undo-by-recompose could not run right now. */
export type RvUndoRecomposeRefusal =
  | 'busy' | 'in-transaction' | 'in-transition' | 'nothing-to-undo' | 'nothing-to-redo' | 'superseded';

export type RvUndoRecomposeOutcome =
  | { ok: true }
  | { ok: false; reason: RvUndoRecomposeRefusal; message: string };

/**
 * Undo the newest op by RE-PROJECTING the log without it (plan-711 §2.3, F3).
 *
 * The answer to two measurements that turn out to have one cause: an op the
 * active projection cannot materialise also cannot be INVERTED there (Spike
 * (c)), and after a projection change the asset executor's tree-bound undo
 * state has deliberately been dropped, so its inverses are in the same position
 * (Spike (d)). Both are "the executor cannot take this op back", and rebuilding
 * the tree from the log-without-it is the correct — and only — general answer.
 *
 * Correct before fast: the cost is one reload plus N `applyForward`, i.e. the
 * price of a projection switch, paid at a moment the user is already crossing
 * one. It is REFUSED rather than queued while the document is busy or inside an
 * open transaction: a mini-recompose replaces the tree, and doing that under a
 * half-collected transaction would leave the transaction's applied children
 * pointing at objects that no longer exist.
 */
export interface RvHistoryRecomposeRequest {
  doc: RvDocument;
  reload: (context: RvRecomposeReloadContext) => Promise<void | RvReloadOutcome>;
  label?: string;
  /** Bound of the replay's gate wait (review round 2, R5). */
  waitBudgetMs?: number;
}

/** Undo across the projection seam; see {@link RvHistoryRecomposeRequest}. */
export async function undoViaRecompose(req: RvHistoryRecomposeRequest): Promise<RvUndoRecomposeOutcome> {
  return moveHistoryViaRecompose(req, 'undo');
}

/** Redo across the same seam, with the same lock, rollback and announcement. */
export async function redoViaRecompose(req: RvHistoryRecomposeRequest): Promise<RvUndoRecomposeOutcome> {
  return moveHistoryViaRecompose(req, 'redo');
}

async function moveHistoryViaRecompose(
  req: RvHistoryRecomposeRequest,
  direction: 'undo' | 'redo',
): Promise<RvUndoRecomposeOutcome> {
  const { doc } = req;
  // plan-2343 T2 (R2-3): a Descend/Back is switching frames — the reload would
  // rebuild a tree that is about to be replaced, and the history move would hit
  // the wrong log. Checked here AND again inside the queue.
  const transition = (): RvUndoRecomposeOutcome => ({
    ok: false, reason: 'in-transition',
    message: `The ${direction} waits for the frame switch — try again in a moment.`,
  });
  if (doc.inTransition) return transition();
  if (doc.transactionOpen) {
    return {
      ok: false,
      reason: 'in-transaction',
      message: `This change can only be ${direction === 'undo' ? 'undone' : 'redone'} once the current operation has finished.`,
    };
  }
  if (doc.busy) {
    return { ok: false, reason: 'busy', message: 'The document is still working — try again in a moment.' };
  }
  if (direction === 'undo' ? !doc.canUndo() : !doc.canRedo()) {
    return { ok: false, reason: direction === 'undo' ? 'nothing-to-undo' : 'nothing-to-redo', message: `There is nothing to ${direction}.` };
  }
  const superseded = await doc.runExclusive(async (): Promise<boolean | 'in-transition'> => {
    if (doc.inTransition) return 'in-transition';
    const history = doc.captureHistory();
    const moved = direction === 'undo' ? history.ops[history.ops.length - 1] : history.redoOps[history.redoOps.length - 1];
    // The same stack move as RvDocument.undo/redo, done before the bake because
    // the tree is rebuilt from the resulting log rather than by an inverse.
    const next = {
      ...history,
      ops: direction === 'undo' ? history.ops.slice(0, -1) : [...history.ops, moved],
      redoOps: direction === 'undo' ? [...history.redoOps, moved] : history.redoOps.slice(0, -1),
    };
    // Silent: no commit hook/history event can persist the provisional recipe.
    doc.restoreHistory(next);
    let treeReplaced = false;
    const outOfTree = direction === 'undo' ? 'inverse' : 'forward';
    let outOfTreeMoved = false;
    /** Take the hook's write back before a rollback (best effort). */
    const compensateOutOfTree = async (): Promise<void> => {
      if (!outOfTreeMoved) return;
      outOfTreeMoved = false;
      try {
        await doc.executor.applyOutOfTree?.(moved, outOfTree === 'inverse' ? 'forward' : 'inverse');
      } catch (compensation) {
        console.warn('[rv-document-projection] out-of-tree state could not be taken back:', compensation);
      }
    };
    const reload = async () => {
      const outcome = await req.reload({ onTreeReplaced: () => { treeReplaced = true; } });
      treeReplaced = true;
      return outcome;
    };
    try {
      const { reloaded, replay } = await reloadAndReplayLocked(
        { ...req, reload }, projectedOps(opsAfterLastMarker(next.ops), doc.mode), true,
      );
      if (replay.superseded) {
        // The viewer belongs to another document now. Never reload over it.
        doc.restoreHistory(history);
        return true;
      }
      // State outside tree and log (camera start position) that the skipped
      // inverse/forward would have written. BEFORE the pending tail: the tail
      // follows the moved op in the log and its forward replay writes the same
      // state, so the effective order must be the log order. The hook
      // compensates its own partial work before throwing into the rollback; a
      // later failure takes it back via compensateOutOfTree.
      await doc.executor.applyOutOfTree?.(moved, outOfTree);
      outOfTreeMoved = true;
      const pending = await doc.replayPendingLocked(reloaded?.replayGate, req.waitBudgetMs, { announce: false });
      if (pending === 'superseded') {
        // Another document took the viewer while the tail waited: the move did
        // not happen, and the hook must not keep its write.
        await compensateOutOfTree();
        doc.restoreHistory(history);
        return true;
      }
      // Do not restore `next` again: the pending replay may have appended ops.
      doc.announceHistory();
      return false;
    } catch (e) {
      await compensateOutOfTree();
      doc.restoreHistory(history);
      if (isSupersededReload(e)) return true;
      if (treeReplaced) {
        try {
          const { replay } = await reloadAndReplayLocked(
            { ...req, reload }, projectedOps(opsAfterLastMarker(history.ops), doc.mode), true,
          );
          if (replay.superseded) throw new Error('The recovery replay was superseded.');
        } catch (recoveryError) {
          doc.markProjectionStale();
          reportProblem({
            id: `undo-recompose-failed:${doc.id}`,
            code: 'undo-recompose-failed', severity: 'error',
            title: 'The document view could not be restored',
            detail: `Reopen '${req.label ?? doc.name}' before editing. ${direction} failed: ${String(e)}. Recovery failed: ${String(recoveryError)}`,
          });
        } finally {
          // Recovery rebuilds the committed log only. Work that was pending
          // before the move stays pending, with its original order intact.
          doc.restoreHistory(history);
        }
      }
      throw e;
    }
  });
  if (superseded === 'in-transition') return transition();
  if (superseded) {
    return { ok: false, reason: 'superseded', message: `Another document was opened while the ${direction} was rebuilding the view.` };
  }
  return { ok: true };
}
