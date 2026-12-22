// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 — the ONE serial placement-transform channel of the layout planner,
 * split out of `index.ts` (file-size ratchet, train Z). It owns the job queue
 * (`queue`), the transaction coordination of isolated jobs (`runTransaction`,
 * `isolated`), the echo guard of the planner's own `layout-transform-update`
 * events, the preview reset after a refusal and the cold-cache mount follow-up.
 * The planner reaches it through {@link PlacementChannelHost}, the narrow set of
 * plugin members it needs (same pattern as `ParametricSwapHost`).
 */

import { Euler, MathUtils, Quaternion, Vector3 } from 'three';
import type { Matrix4, Object3D } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import type { LayoutStore } from './rv-layout-store';
import { findWebPivotMarker, webPivotMountHeight } from '../../core/engine/rv-placement-pivot';
import { placementGestureLabel } from './planner-gesture-commit';
import { makeComposite, type RvCompositeOp } from '../../core/ops/rv-unified-ops';
import type { RvDocument, RvTransactionOptions } from '../../core/ops/rv-document';
import { getSceneStore } from '../../core/hmi/scene/scene-store-singleton';
import { CommandError } from '../../core/hmi/rv-command-registry';
import {
  buildPlacementTransformOp, transformPlacementOp,
  type PlacementPose, type PlacementTransformBuild, type PlacementTransformRoot,
} from '../../core/hmi/placement-transform-op';
import { COALESCE_WINDOW_MS } from '../../core/ops/rv-op-utils';
import { clearProblem, reportProblem } from '../../core/hmi/problems-store';

type V3 = [number, number, number];

/** Problems id of a refused placement transform (plan-2592 K3). */
const PLACEMENT_MOVE_REFUSED = 'placement-move-refused';

/** The answer of one job of the serial placement-transform channel. */
type PlacementJobResult = { ok: true; build: PlacementTransformBuild | null } | { ok: false; refusal: string };

/** One target of a placement-transform job (scale omitted = keep the committed one). */
type PlacementJobEntry = { id: string; position: V3; rotation: V3; scale?: V3 };

/** plan-2592 1b: the part of the planner's document an isolated placement job needs. */
type PlacementJobDocument = Pick<RvDocument, 'inTransaction' | 'transactionOpen' | 'whenNoTransaction'>;
/** How long an isolated placement job waits for a foreign open transaction before it is refused. */
const PLACEMENT_JOB_WAIT_MS = 30_000;
const PLACEMENT_JOB_WAIT_REFUSAL = 'Another edit is still open on this document; the placement edit was not applied';
/** The answer when the document queue returned no result for a job. */
const noEdits = (): PlacementJobResult => ({ ok: false, refusal: 'The document does not accept edits right now' });
/** A rejected job as a refusal (never an escaping error). */
const refused = (e: unknown): PlacementJobResult => ({ ok: false, refusal: e instanceof Error ? e.message : String(e) });

/** A placement dropped as the loading placeholder whose mount follow-up is still pending. */
type PendingMount = { droppedY: number; heightChanged: boolean; node: Object3D | null };

/** The ONE history entry of an isolated placement job, labelled like its command (never coalesces). */
function ownPlacementEntry(label: string, op: PlacementTransformBuild['op']): RvCompositeOp {
  return op.kind === 'composite'
    ? makeComposite('scene', label, op.ops, op.meta) as RvCompositeOp
    : makeComposite('scene', label, [op]) as RvCompositeOp;
}

export function samePlacementPose(a: PlacementPose, b: PlacementPose): boolean {
  const eq = (x: readonly number[], y: readonly number[]): boolean => x.every((v, i) => Math.abs(v - y[i]) <= 1e-9);
  return eq(a.position, b.position) && eq(a.rotation, b.rotation) && eq(a.scale, b.scale);
}

/** Internal host seam: the plugin members the channel reads (no command policy here). */
export interface PlacementChannelHost {
  readonly store: LayoutStore;
  readonly _viewer: RVViewer | null;
  readonly _objectMap: Map<string, Object3D>;
  readonly _idByObject: WeakMap<Object3D, string>;
  recordParentOf(id: string): Object3D | null;
  applyTransformById(id: string, position: V3, rotation: V3, scale: V3): void;
}

export class PlacementChannel {
  constructor(private readonly h: PlacementChannelHost) {}

  private readonly _gestureJobs = new Set<Promise<PlacementJobResult>>();

  /** Await selection's final poses, not background mounts waiting for a transaction to close. */
  async whenSettled(): Promise<void> {
    while (this._gestureJobs.size) {
      const results = await Promise.all([...this._gestureJobs]);
      const refusal = results.find(result => !result.ok);
      if (refusal && !refusal.ok) throw new CommandError(refusal.refusal, { code: PLACEMENT_MOVE_REFUSED }, 'refused');
    }
  }

  /** >0 while a planner writer emits the event for a pose it already queued. */
  echoDepth = 0;
  echo(emit: () => void): void {
    this.echoDepth++;
    try { emit(); } finally { this.echoDepth--; }
  }
  /** Jobs of the channel not settled yet, per placement id. */
  readonly pending = new Map<string, number>();

  /** >0 while a transaction the planner opened for ONE of its own jobs is open (place, Inspector scrub). */
  private _ownTxnDepth = 0;
  /** Coalesce key of the Inspector scrub whose own transaction is open (its later steps fold into it). */
  private _openScrubKey: string | null = null;

  /**
   * plan-2592 K4, cold cache — placements committed while their root was still the
   * loading placeholder, with the height the drop gave them. A placeholder has no
   * WebPivot marker, so a mounted part was dropped at y 0 / the surface; the real
   * geometry brings the marker. `heightChanged` is set by every placement-transform
   * job that changes this placement's height after the drop, once that job APPLIED
   * (also inside a transaction, before or after the swap, committed or later undone):
   * any such change decided the height, the mount never overrides it. A job the
   * builder or a document guard refused applied nothing and decides nothing, so the
   * mount still follows (plan-2592 phase 3, 1b carry-over). `node` is the real
   * root once the geometry landed. Runtime state of this session only (cleared with
   * the placement and on model change; the mount job consumes it); a loaded document
   * never enters it.
   */
  readonly mounts = new Map<string, PendingMount>();

  /**
   * Model change and plugin teardown: drop the pending mounts and retire the
   * refusal notice — it names a placement of the document that is going away
   * (plan-769 9.12, lifecycle `owner-teardown`).
   */
  clear(): void {
    this._gestureJobs.clear();
    this.mounts.clear();
    clearProblem(PLACEMENT_MOVE_REFUSED);
  }

  /** The geometry of placement `id` landed: book its mount follow-up when one is pending. */
  afterSwap(id: string): void {
    const pendingMount = this.mounts.get(id);
    if (pendingMount && !pendingMount.node) this._raiseToMountHeightAfterSwap(id, pendingMount);
  }

  /**
   * The real geometry of a placement dropped as a placeholder has landed: book ONE
   * follow-up job to the mounting height through the placement-transform channel (an
   * isolated job, its own undo step). Nothing is decided here: the job re-checks the
   * mount condition in its EXECUTING queue slot ({@link _mountEntryInSlot}) and builds
   * the target there from the committed state, so a height set while it waited (also
   * inside a transaction it waited behind), a removed placement, a model change or an
   * undo of the drop all leave it without an op.
   */
  private _raiseToMountHeightAfterSwap(id: string, pending: PendingMount): void {
    const node = this.h._objectMap.get(id);
    if (!node) { this.mounts.delete(id); return; }
    pending.node = node;
    const committed = this.pose(id);
    void this.queue(
      [{ id, position: committed?.position ?? [0, 0, 0], rotation: committed?.rotation ?? [0, 0, 0], scale: committed?.scale }],
      { isolated: `Mount ${node.name}`, resolveEntries: () => this._mountEntryInSlot(id) },
    );
  }

  /**
   * plan-2592 1b fix — the mount target, decided in the executing queue slot of the
   * mount job from the committed state: Y = MountHeight, X/Z/rotation/scale as
   * committed now. Null (no op) when the pending mount is gone (placement removed,
   * model changed), the real root is no longer the one the swap saw (undo/redo of
   * the drop), a height change happened since the drop, the part is no mounted part,
   * or it already sits at its height. Consumes the pending mount either way.
   */
  private _mountEntryInSlot(id: string): PlacementJobEntry[] | null {
    const pending = this.mounts.get(id);
    this.mounts.delete(id);
    if (!pending || pending.heightChanged || !pending.node) return null;
    const node = this.h._objectMap.get(id);
    const committed = this.pose(id);
    if (!node || node !== pending.node || !committed || !findWebPivotMarker(node)) return null;
    const mount = webPivotMountHeight(node);
    if (!(mount > 0)) return null;
    if (Math.abs(committed.position[1] - pending.droppedY) > 1e-9) return null;
    if (Math.abs(committed.position[1] - mount) <= 1e-9) return null;
    return [{ id, position: [committed.position[0], mount, committed.position[2]], rotation: committed.rotation, scale: committed.scale }];
  }

  /**
   * {@link LayoutPlannerPlugin.moveById} with what followed the placement (plan-2592 K3): the
   * programs carried along and the shared waypoints left in place. Null when the
   * id is unknown; a refused move (scaled placement, ownership, document guard)
   * throws. Runs as a job of the serial placement-transform channel: the before
   * pose is the committed one when the job runs, never one captured here.
   *
   * `isolated` (plan-2592 1b, the label of the history entry): the job is its own
   * history entry and never folds into a transaction it does not own; the promise
   * settles only after that entry is recorded (or the job was refused, with nothing
   * recorded). Without it the job folds into the caller's open transaction.
   */
  async move(
    id: string,
    position: V3,
    rotation: V3,
    opts?: { isolated?: string },
  ): Promise<PlacementTransformBuild | null> {
    const h = this.h;
    const obj = h._objectMap.get(id);
    if (!obj) return null;
    const res = await this.queue([{ id, position, rotation }], { isolated: opts?.isolated });
    if (!res.ok) throw new CommandError(res.refusal, { code: PLACEMENT_MOVE_REFUSED, placementId: id }, 'refused');
    if (h._viewer) {
      const path = h._viewer.registry?.getPathForNode(obj);
      if (path) this.echo(() => h._viewer!.emit('layout-transform-update', { path, position, rotation }));
      h._viewer.markRenderDirty();
    }
    const zero: PlacementPose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
    return res.build ?? { op: transformPlacementOp({ placementId: id, before: zero, after: zero }),
      carried: [], compensated: [], skipped: [], refusal: null };
  }

  /**
   * plan-2592 — a writer outside the planner (the snap flip) moves placement root
   * `root` to world matrix `newWorld` through the channel. The live node shows the
   * pose as a preview at once; the promise settles when the job committed (ok) or
   * was refused (the preview is back at the committed pose, Problems names why).
   * A node that is no placement: `placement: false`, nothing done.
   */
  async commitWorld(root: Object3D, newWorld: Matrix4): Promise<{ ok: boolean; placement: boolean; refusal?: string }> {
    const id = this.h._idByObject.get(root);
    if (!id) return { ok: true, placement: false };
    const frame = this.h.recordParentOf(id);
    frame?.updateWorldMatrix(true, false);
    const local = frame ? frame.matrixWorld.clone().invert().multiply(newWorld) : newWorld.clone();
    const p = new Vector3(), q = new Quaternion(), s = new Vector3();
    local.decompose(p, q, s);
    const e = new Euler().setFromQuaternion(q);
    const rotation: V3 = [MathUtils.radToDeg(e.x), MathUtils.radToDeg(e.y), MathUtils.radToDeg(e.z)];
    root.position.copy(p); root.quaternion.copy(q); root.scale.copy(s); root.updateMatrixWorld(true);
    const res = await this.queue([{ id, position: [p.x, p.y, p.z], rotation, scale: [s.x, s.y, s.z] }], {});
    return res.ok ? { ok: true, placement: true } : { ok: false, placement: true, refusal: res.refusal };
  }

  /** The recorded (store) pose of a placement — the COMMITTED pose — or null when it has no record yet. */
  pose(id: string): PlacementPose | null {
    const snap = this.h.store.getSnapshot().placed.find(c => c.id === id);
    return snap ? { position: [...snap.position] as V3,
      rotation: [...snap.rotation] as V3,
      scale: [...(snap.scale ?? [1, 1, 1])] as V3 } : null;
  }

  private _transformRoots(entries: ReadonlyArray<{ id: string; before: PlacementPose; after: PlacementPose }>): PlacementTransformRoot[] {
    const roots: PlacementTransformRoot[] = [];
    for (const e of entries) {
      const node = this.h._objectMap.get(e.id);
      if (node) roots.push({ placementId: e.id, node, frame: this.h.recordParentOf(e.id), before: e.before, after: e.after });
    }
    return roots;
  }

  /** The planner's document when the store exposes it (the SceneStore does; minimal test doubles do not). */
  private _jobDocument(): PlacementJobDocument | null {
    const doc = (getSceneStore() as unknown as { document?: PlacementJobDocument } | null)?.document;
    return doc && typeof doc.whenNoTransaction === 'function' ? doc : null;
  }

  /**
   * plan-2592 1b — may a placement command run as an ISOLATED job? False when it is
   * called inside its caller's transaction (align, path network: several moves as
   * one step), where it folds into that step as before, or when the store cannot
   * isolate. A transaction the planner opened for one of its own jobs is never a
   * caller's: a command arriving while it is open waits for it instead of folding in.
   */
  isolated(): boolean {
    const doc = this._jobDocument();
    return !!doc && !(doc.inTransaction && this._ownTxnDepth === 0);
  }

  /**
   * plan-2592 1b — run `fn` as ONE undo step in a transaction of its own (`layout.place`:
   * add + height move). Isolated: it is admitted only when no other transaction holds
   * the document, so a concurrent job never shares it, and it settles after its own
   * commit or rollback. Inside a caller's transaction ({@link isolated} false) it
   * folds into that one, as before.
   */
  async runTransaction<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const store = getSceneStore();
    if (!store) return fn();
    return this._runOwnTransaction(store, label, fn);
  }

  /**
   * plan-2592 1b / plan-2596 — the ONE transaction coordination of planner jobs that
   * need a transaction of their own (`layout.place`, Inspector scrub with its coalesce
   * key, isolated jobs). Isolated ({@link isolated}, or `always`): an `isolated`
   * transaction of the document, i.e. a FIFO admission ticket that the document opens
   * itself once the previous transaction settled (also one still rolling back) - check
   * and reservation are one step, so no concurrent job shares it, a stream of other
   * transactions cannot starve it (A6), and a refusal or rollback of another job never
   * takes it back. A ticket not admitted within {@link PLACEMENT_JOB_WAIT_MS} is
   * withdrawn and refused; a disposed document rejects it at once (S3). Both paths
   * clear the timer, and `fn` never starts afterwards. Inside a caller's transaction
   * (align, path network) it folds into that one, as before.
   */
  private async _runOwnTransaction<T>(store: NonNullable<ReturnType<typeof getSceneStore>>, label: string,
    fn: () => Promise<T>, txOpts?: RvTransactionOptions, always = false): Promise<T> {
    const doc = this._jobDocument();
    if (!doc || (!always && !this.isolated())) return store.withTransaction(label, fn, txOpts);
    const wait = new AbortController();
    const timer = setTimeout(() => wait.abort(new Error(PLACEMENT_JOB_WAIT_REFUSAL)), PLACEMENT_JOB_WAIT_MS);
    try {
      return await store.withTransaction(label, async () => {
        clearTimeout(timer);
        this._ownTxnDepth++;
        try { return await fn(); } finally { this._ownTxnDepth--; }
      }, { ...txOpts, isolated: true, signal: wait.signal });
    } finally { clearTimeout(timer); }
  }

  /**
   * plan-2592 (gate round 2, a/b) — the ONE serial placement-transform channel.
   *
   * Every writer (drag end, rotate, flip, multi-select drag, Inspector,
   * Set-Position, `layout.move` / MCP, snap flip) hands its TARGET pose here. The
   * job runs INSIDE the document queue (`applyPlanned`): it reads the before pose
   * of each placement (the record, which only committed ops change) AND the point
   * poses from the same committed state, builds, applies and confirms in one slot.
   * Nothing is captured outside.
   *
   * The live nodes are the preview: they may run ahead of the committed state while
   * jobs wait. The store record is the committed state (the forward executor
   * `applyTransformById` writes it). A refused job (builder, participant, document
   * guard) records nothing and puts the preview of its placements back to their
   * last COMMITTED pose; jobs queued behind it read the committed state when they
   * run, so they are rebuilt from it — nothing inherits an unconfirmed pose.
   *
   * `isolated` (plan-2592 1b, `layout.move` / MCP): the job is its OWN history entry
   * (labelled `isolated`), recorded directly, never into a transaction: it is admitted
   * like a transaction of its own (plan-2596, FIFO, see {@link _runOwnTransaction}), so
   * no foreign transaction collects while its slot runs; a transaction folded in or begun
   * while its op applies does not take it either (`applyPlanned` `ownEntry`). Its
   * promise settles after that entry is in the history, so no later refusal or
   * rollback can take it back.
   *
   * `gesture` (2543a, drag end of the gizmo and of a multi-select pivot): the job's
   * op — the placement move(s) WITH the carried program edits — is recorded as ONE
   * gesture composite (`Move object` / `Move N objects`). A composite never
   * coalesces, so every drag is exactly one history step and one undo step, also
   * when two drags follow inside the coalesce window. Before pose, carried set,
   * refusal reset and serial order stay those of the channel job.
   */
  queue(
    entries: ReadonlyArray<PlacementJobEntry>,
    opts: { coalesce?: boolean; onCommitted?: () => void; isolated?: string; gesture?: boolean; resolveEntries?: () => ReadonlyArray<PlacementJobEntry> | null },
  ): Promise<PlacementJobResult> {
    const h = this.h;
    const ids = entries.map(e => e.id);
    const sceneStore = getSceneStore();
    if (!h._viewer || !sceneStore) {
      const live = opts.resolveEntries ? opts.resolveEntries() ?? [] : entries;
      for (const e of live) h.applyTransformById(e.id, e.position, e.rotation, e.scale ?? this.pose(e.id)?.scale ?? [1, 1, 1]);
      opts.onCommitted?.(); h.store.autoSave();
      return Promise.resolve({ ok: true, build: null });
    }
    for (const id of ids) this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    /** Placements with a pending cold-cache mount whose height the LAST plan of this job changes. */
    const heightIds = new Set<string>();
    const plan = (): { op: PlacementTransformBuild['op'] | null; result: PlacementJobResult } => {
      heightIds.clear();
      const zero: PlacementPose = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
      // plan-2592 1b fix: a job may decide its target only here, in its executing slot
      // (the cold-cache mount reads the committed state now).
      const live = opts.resolveEntries ? opts.resolveEntries() : entries;
      if (!live) return { op: null, result: { ok: true, build: null } };
      let recorded = true;
      const roots = this._transformRoots(live.map(e => {
        const committed = this.pose(e.id);
        if (!committed) recorded = false;
        const before = committed ?? zero;
        return { id: e.id, before, after: { position: e.position, rotation: e.rotation, scale: e.scale ?? before.scale } };
      })).filter(r => !samePlacementPose(r.before, r.after));
      if (roots.length === 0) return { op: null, result: { ok: true, build: null } };
      // plan-2592 1b fix: a height change of a placement whose cold-cache mount is
      // still pending decides its height — but only once it APPLIED (marked below,
      // after a successful job). A builder or document-guard refusal decides nothing.
      for (const r of roots) {
        if (this.mounts.has(r.placementId) && Math.abs(r.before.position[1] - r.after.position[1]) > 1e-9) {
          heightIds.add(r.placementId);
        }
      }
      // A placement without a record yet (being created) books the plain op, nothing carried.
      const b = buildPlacementTransformOp(roots, recorded ? h._viewer?.registry : null);
      if (b.refusal) return { op: null, result: { ok: false, refusal: b.refusal } };
      if (!opts.gesture) return { op: b.op, result: { ok: true, build: b } };
      // 2543a: the gesture composite is the payload of this ONE job.
      const gesture = ownPlacementEntry(placementGestureLabel(roots.length), b.op);
      return { op: gesture, result: { ok: true, build: { ...b, op: gesture } } };
    };
    const store = sceneStore as unknown as {
      applyPlanned?: (p: typeof plan, o?: { ownEntry?: boolean }) => Promise<PlacementJobResult | null>;
      applyOp(op: PlacementTransformBuild['op']): Promise<void>;
    };
    const run = (): Promise<PlacementJobResult> => {
      const applied = typeof store.applyPlanned === 'function'
        ? store.applyPlanned(plan).then(r => r ?? noEdits())
        : (() => { const p = plan(); return p.op ? store.applyOp(p.op).then(() => p.result) : Promise.resolve(p.result); })();
      // Never let a refusal escape into a (nested) transaction: it would roll back
      // the committed jobs it shares the transaction with.
      return applied.catch(refused);
    };
    const doc = this._jobDocument();
    const isolatedLabel = opts.isolated;
    // plan-2596 (A6): the isolated job holds an admitted transaction of its own while its
    // slot plans and applies - no foreign transaction is collecting then - and records
    // its op as its OWN entry (`ownEntry`), so that reservation commits nothing itself.
    const runIsolated = (label: string, applyPlanned: NonNullable<typeof store.applyPlanned>): Promise<PlacementJobResult> =>
      this._runOwnTransaction(sceneStore, label, () => applyPlanned(() => {
        const p = plan();
        if (!p.op || !p.result.ok || !p.result.build) return p;
        const entry = ownPlacementEntry(label, p.op);
        return { op: entry, result: { ok: true, build: { ...p.result.build, op: entry } } };
      }, { ownEntry: true }).then(res => res ?? noEdits()), undefined, true);
    const job = opts.coalesce
      // A continuous edit (Inspector number scrub) of the same placements stays ONE undo step.
      // plan-2592 1b fix: through the same transaction coordination as `layout.place` —
      // it begins only when no other transaction is open (waiting outside every slot),
      // so it never nests into a foreign or a place transaction whose later refusal
      // would roll it back; a concurrent command waits for it, never folds in.
      // Steps of the SAME scrub arriving while its own transaction is still open fold
      // into it (one gesture, as before); every other open transaction is waited for.
      ? (() => {
        const key = `placement-transform:${ids.join(',')}`;
        const txOpts = { coalesce: { key, windowMs: COALESCE_WINDOW_MS } };
        if (this._openScrubKey === key && doc?.inTransaction) return sceneStore.withTransaction('Move placement', run, txOpts);
        return this._runOwnTransaction(sceneStore, 'Move placement', () => { this._openScrubKey = key; return run(); }, txOpts)
          .finally(() => { if (this._openScrubKey === key) this._openScrubKey = null; });
      })()
      : isolatedLabel !== undefined && doc && typeof store.applyPlanned === 'function'
        ? runIsolated(isolatedLabel, store.applyPlanned.bind(store))
        : run();
    const settled = job.catch(refused)
      .then((res: PlacementJobResult) => {
        for (const id of ids) {
          const n = (this.pending.get(id) ?? 1) - 1;
          if (n > 0) this.pending.set(id, n); else this.pending.delete(id);
        }
        if (res.ok) {
          // The height change applied: it decided the height, the pending mount never overrides it.
          if (res.build) for (const id of heightIds) { const pending = this.mounts.get(id); if (pending) pending.heightChanged = true; }
          opts.onCommitted?.();
          if (res.build) { clearProblem(PLACEMENT_MOVE_REFUSED); h.store.autoSave(); }
        } else {
          this._resetPreview(ids);
          reportProblem({ id: PLACEMENT_MOVE_REFUSED, code: PLACEMENT_MOVE_REFUSED, severity: 'warning',
            title: 'Placement move refused', detail: res.refusal });
        }
        return res;
      });
    if (opts.gesture) {
      this._gestureJobs.add(settled);
      void settled.then(() => this._gestureJobs.delete(settled), () => this._gestureJobs.delete(settled));
    }
    return settled;
  }

  /** (b) The preview of `ids` returns to the last COMMITTED pose (the record). */
  private _resetPreview(ids: readonly string[]): void {
    const h = this.h;
    for (const id of ids) {
      const committed = this.pose(id);
      const obj = h._objectMap.get(id);
      if (!committed || !obj) continue;
      h.applyTransformById(id, committed.position, committed.rotation, committed.scale);
      const path = h._viewer?.registry?.getPathForNode(obj);
      if (path) this.echo(() => h._viewer!.emit('layout-transform-update', { path, position: committed.position, rotation: committed.rotation }));
    }
    h._viewer?.markRenderDirty();
  }
}
