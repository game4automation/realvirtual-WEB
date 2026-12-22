// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-projection — ONE op log, two projections (plan-711 Phase 2+3).
 *
 * The document merge (plan-703) made scene and editor share a class; plan-711
 * makes them share an INSTANCE when they show the same document. That is not
 * "one tree, two windows": there is always exactly one active projection, and a
 * mode change is a RECOMPOSE of the shared log into the other one —
 * `captureHistory` → rebuild the tree → replay onto it WITHOUT recording →
 * `restoreHistory`, the pattern `rv-document-recompose.ts` established for
 * Descend/Back. This module is that pattern, generalised, so there is one
 * implementation with one lock scope rather than a second, differently-locked
 * copy (plan-711 R2-Arch-F2/F3). `recomposeFrame` now calls it.
 *
 * ══ What the spike changed about the replay (plan-711 Spike (a)/(e)) ═════════
 *
 * The plan text said "the recompose applies ALL ops of the log, each in the way
 * its projection means". That is not implementable, because "in the way its
 * projection means" does not exist in the executor: `resolveOpTarget` routes by
 * ORIGIN, and only the four `'both'` kinds follow the mode. An unfiltered
 * replay therefore does not skip the foreign ops — it runs them against the
 * WRONG TREE:
 *
 *  - a scene op (`addPlacement`) replayed in the editor projection reaches the
 *    scene executor, needs the layout planner the editor does not register, and
 *    is swallowed into a console warning. Reported success, nothing built
 *    (MESSUNG a2).
 *  - an asset op (`deleteNode`) replayed in the scene projection is NOT
 *    swallowed and NOT skipped — it deletes a node out of the scene's tree
 *    (MESSUNG e3).
 *
 * The second is data loss, so the replay is FILTERED by
 * {@link projectedOps}, recursively per composite child: an op materialises through
 * `applyForward` only if it belongs to that projection. Everything else reaches
 * the other side through BYTES — the scene's ops through the scene bake (which
 * is what writes placement reference nodes in the first place), the editor's
 * through the authored-tree export that replaces the bake's source. That is the
 * §2.3 bake rule the spike settled as "projizierter Baum".
 *
 * ── Undo across the seam (Spike (c)/(d)) ────────────────────────────────────
 *
 * {@link needsRecomposeToUndo} is KIND-triggered and asked BEFORE the inverse
 * runs. "Try it and recompose if it fails" was the plan's first shape and the
 * spike killed it: the inverse does not fail. The scene executor swallows, the
 * common asset kinds `if (!node) return`, the log pops either way, and nothing
 * anywhere reports a problem — log and tree diverge in silence (MESSUNG c1).
 * The same answer covers Spike (d): after a projection change the asset
 * executor's tree-bound undo state (`_trash`, `_trashGroup`, …) is deliberately
 * dropped, so those inverses are only correct through a re-projection too.
 * Undo AND redo silently move the history before the bake reads it (plan-2343),
 * replay the matching composite children, move the executor's out-of-tree state
 * (`applyOutOfTree`, e.g. the camera start position), then announce the change.
 * A failed rebuild restores history and, after a tree swap, reprojects it too.
 * Both refuse while the document is in a Descend/Back transition.
 */

import { DEFAULT_REPLAY_WAIT_BUDGET_MS, type RvDocument } from './rv-document';
import { referenceRewriteRangesOf, type RvOp, type RvPrimitiveOp } from './rv-unified-ops';
import { resolveOpTarget, type RvDocumentMode } from './rv-unified-executors';
import { planPlacedReplay, type RvPlacedSkipReason } from './rv-placed-replay';

/**
 * Does `op` materialise in `projection` when applied through the executor?
 *
 * A MIXED composite answers false: `resolveOpTarget` returns null for it, the
 * executor routes each child on its own, so an inverse cannot take the whole
 * entry back in this projection. Replay uses `projectedOps` to select children;
 * the undo/redo decision still concerns the WHOLE history entry. The one
 * exception is a {@link PROJECTION_NEUTRAL_KINDS} child: it lands on the right
 * tree in either projection, so a composite is judged by its OTHER children.
 */
export function isProjectedInto(op: RvOp, projection: RvDocumentMode): boolean {
  if (op.kind === 'composite' && op.ops.some((child) => PROJECTION_NEUTRAL_KINDS.has(child.kind))) {
    // The executor splits a mixed composite and routes each child on its own.
    return op.ops.every((child) => isProjectedInto(child, projection));
  }
  if (PROJECTION_NEUTRAL_KINDS.has(op.kind)) return true;
  return resolveOpTarget(op, projection) === projection;
}

/**
 * plan-2330 Phase 3a-fix-2 (re-review R1): op kinds whose executor acts on the
 * MAIN MODEL ROOT (`viewer.currentModelRoot`) whichever projection is on screen,
 * so they materialise — and invert — in BOTH projections.
 *
 * `setSceneSetting` reaches the scene executor by origin, but that executor only
 * writes a field of the root's `SceneSettings` block, and the editor projection's
 * root is the same document's root (loaded from the scene's bake). Treating it as
 * foreign to the editor would send its undo through {@link undoViaRecompose} —
 * correct since plan-2343 (the history moves before the reload), but a whole
 * reload for one field. A composite with other foreign children still takes the
 * recompose path, which plan-2343 fixed (T1). Re-writing the
 * value in a projected replay onto a tree whose bake already holds the fold is
 * idempotent (last write wins — the fold `materialise()` makes).
 */
const PROJECTION_NEUTRAL_KINDS: ReadonlySet<RvOp['kind']> = new Set<RvOp['kind']>(['setSceneSetting', 'setRootComponentField']);

/**
 * plan-2624: the part of `log` a rebuilt tree still needs — everything AFTER the
 * last base-switch marker (`integrateReference`, `editorReturn`). The tree is
 * loaded from bytes that already contain what lies before it; replaying that
 * part would apply it twice (the plan-576 "second bind doubles createNode"
 * defect). Same rule as `opsAfterBaseSwitch` (rv-scene-edits), inlined to keep
 * the scene module off this path.
 */
export function opsAfterLastMarker<T extends RvOp>(log: readonly T[]): readonly T[] {
  for (let i = log.length - 1; i >= 0; i--) {
    const kind = log[i].kind;
    if (kind === 'integrateReference' || kind === 'editorReturn') return log.slice(i + 1);
  }
  return log;
}

/**
 * plan-2624 (A10): Descend/Back (`replay: 'all'`) folds the WHOLE log onto the
 * frame's bytes. With a "Return from editor" in it, the ops before the marker
 * are already in the marker's bytes and would be resolved by path again — so
 * the recompose is refused with this message instead, until plan-576 gives
 * Descend/Back the marker boundary. Never answered by cutting the log.
 */
export const EDITOR_RETURN_DESCEND_REFUSAL =
  'Not available while the history holds a "Return from editor". Save the scene and open it again first.';

/** The ops of `log` that a `projection`'s tree can be rebuilt from. */
export function projectedOps(log: readonly RvPrimitiveOp[], projection: RvDocumentMode): RvPrimitiveOp[];
export function projectedOps(log: readonly RvOp[], projection: RvDocumentMode): RvOp[];
export function projectedOps(
  log: readonly RvOp[],
  projection: RvDocumentMode,
): RvOp[] {
  const result: RvOp[] = [];
  for (const op of log) {
    if (op.kind === 'composite') {
      const ops: RvPrimitiveOp[] = [];
      const offsets = [0];
      for (const child of op.ops) {
        ops.push(...projectedOps([child], projection));
        offsets.push(ops.length);
      }
      if (ops.length === 0) continue;
      const projected = { ...op, ops };
      if (op.meta?.referenceRewriteRanges && ops.length !== op.ops.length) {
        // These ranges index children. Removing a foreign child must not move
        // a reference-rebind boundary onto the wrong surviving operation.
        const ranges: Array<[number, number]> = [];
        for (const [start, end] of referenceRewriteRangesOf(op)) {
          if (offsets[end] > offsets[start]) ranges.push([offsets[start], offsets[end]]);
        }
        projected.meta = { ...op.meta, referenceRewriteRanges: ranges };
      }
      result.push(projected);
    } else if (isProjectedInto(op, projection)) result.push(op);
  }
  return result;
}

/**
 * Must undoing `op` go through a recompose rather than through the executor?
 *
 * Asked by the undo path BEFORE it acts — see the header for why "the inverse
 * failed" is not a usable trigger.
 */
export function needsRecomposeToUndo(op: RvOp, projection: RvDocumentMode): boolean {
  // plan-2624 (H5): a base-switch marker moves only through its own mechanism (the
  // document's history guards, PREBASE_GONE), never by shifting the history in a recompose.
  if (op.kind === 'editorReturn' || op.kind === 'integrateReference') return false;
  return !isProjectedInto(op, projection);
}

/** One op a replay did not apply (plan-774 F8): its kind and, where it has one, its target path. */
export interface RvReplaySkip {
  kind: string;
  nodePath?: string;
  /**
   * The op's target lies inside PLACED content (`nodePath` is that target):
   * reported as Problems `replay-op-skipped` through the executor. Absent for
   * an own-content op that threw (log line only) and for the tail a superseded
   * gate wait cut off (the document is gone).
   */
  placed?: true;
  /**
   * With `placed`: why it did not land (review fix E4, `rv-placed-replay.ts`) —
   * `baked-away` (placement materialised, node merged away) or `not-loaded`
   * (placement not materialised); absent for an op that threw.
   */
  reason?: RvPlacedSkipReason;
}

/** What a replay did (plan-774 F8). Skips under a reference become `replay-op-skipped` (Phase 4). */
export interface RvReplayResult {
  applied: number;
  skipped: RvReplaySkip[];
  /**
   * Review round 2 (R4): a `gate` wait ended SUPERSEDED mid-replay — another
   * document took the viewer, the rest of the log was not applied. The caller
   * must not answer "done": the tree it replayed onto is not the one on screen.
   */
  superseded?: true;
  /**
   * Review round 2 (R5): the `gate` wait ran out of its budget — the remaining
   * ops on placed content were left unapplied (reported "still loading", kept
   * in the restored history), the own-content ones applied.
   */
  timedOut?: true;
}

/** Options of {@link replayOntoTreeLocked}. */
export interface RvReplayOntoTreeOptions {
  /** History moves must roll back when an executor throws, never half-succeed. */
  throwOnError?: boolean;
  /**
   * How long a `gate` wait may hold the document lock (review round 2, R5).
   * Default {@link DEFAULT_REPLAY_WAIT_BUDGET_MS} — the authoring join's budget.
   */
  waitBudgetMs?: number;
}

/**
 * plan-774 F3: the gate a replay asks before each op — "does this op need
 * placed content that is still materialising?" (`rv-authoring-load.ts`
 * `authoringReplayGate`). Structural here so core ops stay free of the editor.
 * The FIRST op that needs the wait waits once; `wait()` resolving false (the
 * document was superseded) ends the replay — the rest is reported skipped and
 * the result is marked `superseded`. The wait is bounded (review round 2, R5):
 * once the budget is spent, ops still waiting stay unapplied ("still loading").
 */
export interface RvReplayGate {
  needsWait(op: RvOp): boolean;
  wait(): Promise<boolean>;
}

/**
 * What a `reload` may hand back to the replay that follows it: the authoring
 * join's gate (plan-774 F3) when the placements were not ready in time.
 */
export interface RvReloadOutcome {
  replayGate?: RvReplayGate;
}

/**
 * The host must signal the actual tree swap BEFORE any later fallible work
 * (e.g. arena rebuilding). A successful reload also implies a replaced tree;
 * the callback covers a reload that throws after replacing it (plan-2343).
 */
export interface RvRecomposeReloadContext {
  onTreeReplaced(): void;
}

/** Hand the skips under a reference to the executor (Problems `replay-op-skipped`). */
export function reportPlacedSkips(doc: RvDocument, skipped: readonly RvReplaySkip[], what: string): void {
  const placed = skipped.filter((s): s is RvReplaySkip & { nodePath: string } => s.placed === true && typeof s.nodePath === 'string');
  if (placed.length === 0) return;
  try {
    doc.executor.reportReplaySkips?.(placed.map((s) => ({ kind: s.kind, nodePath: s.nodePath, reason: s.reason ?? 'baked-away' })), what);
  } catch (e) {
    console.warn('[rv-document-projection] reporting skipped replay ops failed:', e);
  }
}

/** `gate.wait()` raced against `budgetMs`: true = settled, false = superseded, `'timeout'` = budget spent. */
async function waitBounded(gate: RvReplayGate, budgetMs: number): Promise<boolean | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<boolean | 'timeout'>([
      gate.wait().catch(() => false),
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, budgetMs)); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function skipOf(op: RvOp): RvReplaySkip {
  const nodePath = (op as { nodePath?: unknown }).nodePath;
  return typeof nodePath === 'string' ? { kind: op.kind, nodePath } : { kind: op.kind };
}

/** True for a "a newer load took the viewer" rejection — the loader's abort or the authoring join's supersede. */
export function isSupersededReload(e: unknown): boolean {
  return e instanceof Error && (e.name === 'LoadAbortedError' || e.name === 'OpenSupersededError' || e.name === 'AuthoringLoadSupersededError');
}

/**
 * Apply `ops` to the live tree WITHOUT recording them.
 *
 * The caller MUST already hold the document's queue — this is the inside of
 * {@link recomposeProjection} and of `replayOntoFreshTree`, and taking the lock
 * here would deadlock against the outer `runExclusive` (its tail awaits this
 * one). A single failing op is logged and skipped: the tree came from bytes and
 * may legitimately have moved on, and losing one op is recoverable where losing
 * the whole replay is not. History moves opt into `throwOnError` instead: they
 * must restore the original tree rather than announce a partially replayed edit.
 *
 * plan-774 F8: returns `{ applied, skipped }` — skipped = the ops whose target
 * inside placed content is missing (not applied at all, see
 * `RvExecutor.replayTargetInPlacedContent`), the ops that threw, plus the rest
 * of the log when a `gate` wait ended with the document superseded. The skips
 * under a reference are handed to `executor.reportReplaySkips` → Problems
 * `replay-op-skipped` (path + op kind); the others keep the log line.
 */
export async function replayOntoTreeLocked(
  doc: RvDocument,
  ops: readonly RvOp[],
  what: string,
  gate?: RvReplayGate,
  opts: RvReplayOntoTreeOptions = {},
): Promise<RvReplayResult> {
  const result: RvReplayResult = { applied: 0, skipped: [] };
  // plan-766 §2.4.4: bracket the replay (editor arenas build once at the end).
  doc.executor.beginReplay?.();
  try {
    let waited = false;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (gate && !waited && gate.needsWait(op)) {
        waited = true;
        // Review round 2 (R5): the wait runs INSIDE the document lock, so it is
        // bounded like the draft tail's (E3) — never an endless `runExclusive`.
        const outcome = await waitBounded(gate, opts.waitBudgetMs ?? DEFAULT_REPLAY_WAIT_BUDGET_MS);
        if (outcome === false) {
          // R4: superseded — the rest is not applied and the caller must not
          // report the recompose as done.
          result.superseded = true;
          for (let j = i; j < ops.length; j++) result.skipped.push(skipOf(ops[j]));
          break;
        }
        if (outcome === 'timeout') result.timedOut = true;
      }
      // R5: after the budget ran out, an op whose placed content is STILL
      // materialising is kept unapplied (the caller restores the history, so it
      // stays in the log and the draft) and reported "still loading" — the
      // draft tail's timeout semantics (E3). Own-content ops land as usual.
      if (result.timedOut && gate!.needsWait(op)) {
        const nodePath = doc.executor.replayTargetInPlacedContent?.(op)?.nodePath ?? skipOf(op).nodePath;
        result.skipped.push(nodePath !== undefined
          ? { kind: op.kind, nodePath, placed: true, reason: 'still-loading' }
          : { kind: op.kind, placed: true, reason: 'still-loading' });
        continue;
      }
      // plan-774 F8: a target inside placed content that is not there — the
      // op would no-op silently (a field write on a missing node) — is skipped.
      // Review fixes E4/E5 (`planPlacedReplay`, shared with the draft replay):
      // baked away vs not loaded, and a composite loses only its missing
      // placed children. The history is restored by the caller either way.
      const plan = planPlacedReplay(doc.executor, op);
      for (const s of plan.skips) result.skipped.push({ kind: s.kind, nodePath: s.nodePath, placed: true, reason: s.reason });
      if (!plan.apply) continue;
      try {
        await doc.executor.applyForward(plan.apply);
        result.applied++;
      } catch (e) {
        if (opts.throwOnError) throw e;
        result.skipped.push(plan.placedPath ? { kind: op.kind, nodePath: plan.placedPath, placed: true } : skipOf(op));
        console.warn(
          `[rv-document-projection] op '${op.kind}' did not replay onto the reloaded '${what}' — skipped:`,
          e,
        );
      }
    }
  } finally {
    doc.executor.endReplay?.();
  }
  if (result.skipped.length > 0) {
    console.warn(`[rv-document-projection] replay onto '${what}': ${result.applied} applied, ${result.skipped.length} skipped`);
    reportPlacedSkips(doc, result.skipped, what);
  }
  return result;
}

export interface RvRecomposeRequest {
  /** The document that keeps its log across the rebuild. */
  doc: RvDocument;
  /**
   * The projection to switch INTO. Omit to recompose in place (Descend/Back,
   * which stay inside one projection).
   */
  projection?: RvDocumentMode;
  /**
   * Rebuild the live tree. Runs INSIDE the lock (plan-711 R2-Arch-F3): two
   * fast mode switches must serialise, and the old shape — reload outside,
   * replay inside — left exactly that window open.
   *
   * plan-774 F3: an authoring reload joins its placements before it returns
   * and may hand back the join's replay gate ({@link RvReloadOutcome}). A
   * reload that was SUPERSEDED (another document took the viewer — it rejects
   * with a `LoadAbortedError`) ends the recompose silently: no replay, the
   * history restored as it was.
   */
  reload: () => Promise<void | RvReloadOutcome>;
  /**
   * What the replay applies onto the rebuilt tree.
   *
   *  - `'projected'` (default) — only what the target projection can
   *    materialise; see the header.
   *  - `'all'` — the pre-711 behaviour, kept for the SAME-projection callers
   *    (Descend/Back), whose log is single-origin by construction and whose
   *    fixtures pin the unfiltered count.
   *  - `'none'` — the tree ALREADY contains the ops, so re-applying them would
   *    double them. That is the way back from a bound editor session (the
   *    authored export carries both halves) and the same reason the scene open
   *    and the in-place test session are restore-only: their bytes are the ops.
   */
  replay?: 'projected' | 'all' | 'none';
  /** For the skipped-op warning. */
  label?: string;
  /**
   * Bound of the replay's gate wait inside the lock (review round 2, R5);
   * default {@link DEFAULT_REPLAY_WAIT_BUDGET_MS}.
   */
  waitBudgetMs?: number;
}

/**
 * Rebuild a document's tree and put its op log back on top — the ONE
 * implementation (plan-711 R2-Arch-F2).
 *
 * Order is load-bearing:
 *
 *  1. freeze the history INCLUDING the clean point, or a clean document comes
 *     back dirty (the failure plan-410 R1-2 named);
 *  2. switch the projection BEFORE the replay, so the filter and the executor's
 *     routing agree about what "this projection" means;
 *  3. rebuild the tree through the caller's own load path;
 *  4. replay, without recording — `replayOps` would push a second copy of the
 *     history onto a log that is about to be restored from the freeze;
 *  5. restore, byte-identical, so `dirty` is exactly what it was.
 */
/** What a recompose did: the replay's result, or nothing because its reload was superseded (plan-774 F3). */
export type RvRecomposeOutcome =
  | { status: 'ok'; replay: RvReplayResult }
  | { status: 'superseded' };

/** The rebuild/replay kernel; the caller already owns the document queue. */
export async function reloadAndReplayLocked(req: RvRecomposeRequest, ops: readonly RvOp[], throwOnError = false) {
  const reloaded = await req.reload();
  const replay = await replayOntoTreeLocked(
    req.doc, ops, req.label ?? req.doc.name, reloaded?.replayGate,
    { waitBudgetMs: req.waitBudgetMs, throwOnError },
  );
  return { reloaded, replay };
}

export async function recomposeProjection(req: RvRecomposeRequest): Promise<RvRecomposeOutcome> {
  const { doc, reload } = req;
  return doc.runExclusive(async (): Promise<RvRecomposeOutcome> => {
    // plan-2624 (A10): refused before anything moves — projection, tree, history.
    // A safety net: Descend refuses first (`RvDescendController.canDescend`), so Back never meets one.
    if (req.replay === 'all' && doc.ops.some((op) => op.kind === 'editorReturn')) throw new Error(EDITOR_RETURN_DESCEND_REFUSAL);
    const history = doc.captureHistory();
    if (req.projection) doc.setProjection(req.projection);
    const ops = req.replay === 'none'
      ? []
      : req.replay === 'all'
        ? history.ops
        : projectedOps(opsAfterLastMarker(history.ops), doc.mode);
    let rebuilt: Awaited<ReturnType<typeof reloadAndReplayLocked>>;
    try {
      rebuilt = await reloadAndReplayLocked({ ...req, reload }, ops);
    } catch (e) {
      if (!isSupersededReload(e)) throw e;
      // plan-774 F3: another document took the viewer during the reload — no
      // replay onto its tree; this document's log stays exactly as it was.
      doc.restoreHistory(history);
      return { status: 'superseded' };
    }
    const { reloaded, replay } = rebuilt;
    doc.restoreHistory(history);
    // Review round 2 (R4): the replay's gate wait ended superseded — another
    // document took the viewer mid-replay. Not done; the log stays as it was.
    if (replay.superseded) return { status: 'superseded' };
    // plan-774 review fix E3: a recovered tail that was still waiting for its
    // placed content (kept when a descend superseded its wait) is re-attempted
    // on the fresh tree — Back is exactly that moment.
    if (req.replay !== 'none') await doc.replayPendingLocked(reloaded?.replayGate, req.waitBudgetMs);
    return { status: 'ok', replay };
  });
}
