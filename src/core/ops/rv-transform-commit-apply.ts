// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-transform-commit-apply — the expansion and the atomic apply of a move that
 * a transform-commit participant takes part in (plan-2516 Phase 1). Loaded on
 * the first such move; `RvDocument` only runs the cheap check
 * `movesParticipatingNode` eagerly.
 *
 * Why this exists: a path point (`IKTarget`) stores joint angles that belong
 * to its pose. When the pose changes, the angles must change in the SAME
 * history step, and undo, redo and draft replay must restore both
 * without solving anything again. Macro commands are new edits and solve again.
 * A participant is asked exactly once, when a NEW `transformNode` op is applied, and answers with field writes carrying
 * concrete `value` and `prev`. Everything after that only plays values back.
 *
 * The guarantees, by plan finding:
 *  - R9: a declared type whose participant is not loaded yet REFUSES the move
 *    with its declared reason (and asks for its feature) — a move is never
 *    recorded without its values.
 *  - Participants are SYNCHRONOUS (review round 2, decision of the orchestrator):
 *    `expand` returns its ops; a promise is refused. The IK solve is synchronous.
 *    Work that would need to wait is done before the edit, outside the document
 *    queue, and committed with finished values. While `expand` runs the
 *    document refuses applyOp (reentrancy).
 *  - R5: the caller's abort state and the document identity are checked before
 *    EVERY child of the step and are its execution guard; the COMPLETE step runs
 *    through the op guards before anything applies.
 *  - R1/S1: the step is applied child by child in STRICT mode (a missing target
 *    rejects in every routing). Each child's state is captured just before it
 *    runs, bound to the NODE OBJECT. On a failure the failed child and then the
 *    applied ones (newest first) are restored from those captures — through the
 *    executor while the path still names the captured node, directly on the
 *    captured node otherwise, so a model replaced meanwhile is never touched.
 *  - R3: a caller's composite that moves a participating node is atomic even
 *    when no participant adds anything (the MCP list carries its own AxisPos).
 *  - R6: participants compute from {@link targetWorldMatrixOf}, the world matrix
 *    the node will have, without writing anything.
 */

import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { RvOp, RvPrimitiveOp, RvScenePrimitiveOp, RvSetFieldOp, RvTransformNodeOp } from './rv-unified-ops';
import { makeComposite } from './rv-unified-ops';
import { resolveOpTarget, type RvDocumentMode, type RvExecutor } from './rv-unified-executors';
import { beginSignalSyncWave, endSignalSyncWave } from '../engine/rv-signal-editor-sync';
import type { RVViewer } from '../rv-viewer';
import { applyPrimitiveForward } from '../hmi/scene/rv-scene-executors';
import { placementOpGuard } from '../hmi/placement-write-loader';
import { applyLocalPose, refreshWorldMatricesDeep } from '../engine/rv-node-transform';
import { transformCommitMatchesOn } from '../engine/rv-transform-commit-participants';
import { isPlacementCarried } from '../engine/rv-placement-carried';
import { TransformCommitRefusal, type TransformCommitMatch } from '../engine/rv-transform-commit-types';
import { setOpExecutionGuard } from './rv-op-execution-guard';

/** What the document lends the expansion: its executor and a few private hooks. */
export interface TransformCommitHost {
  readonly executor: RvExecutor;
  readonly mode: RvDocumentMode;
  isDisposed(): boolean;
  /** The document's op guards; throws the refusal. */
  checkGuards(op: RvOp): void;
  /** Bracket a (synchronous) `expand` call: the document refuses applyOp inside. */
  enterExpand(): void;
  leaveExpand(): void;
  /** Silence store notifications while a failed step is compensated. */
  pauseNotify(paused: boolean): void;
}

/** A move with what its participants added. */
export interface ExpandedTransformEdit {
  /** What is recorded: the caller's op, or the composite with the added ops. */
  readonly entry: RvOp;
  /**
   * Apply all children atomically (rejects with nothing left applied).
   * `beforePrimitive` (plan-2599 K5): called with each child immediately before it executes.
   */
  apply(beforePrimitive?: (op: RvPrimitiveOp) => void): Promise<void>;
}

const _parentInv = new Matrix4();
const _local = new Matrix4();
const _p = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();

type Trs = { position: [number, number, number]; quaternion: [number, number, number, number]; scale: [number, number, number] };

/**
 * The node's local TRS as the executors will see it. A node the loader froze
 * has a stale local TRS; its trustworthy local pose is the baked world matrix
 * relative to the baked parent (the rule of `ensureMovableTransform`).
 */
export function localPoseOf(node: Object3D): Trs {
  if ((node.userData as Record<string, unknown>)?.__rvMovable || node.matrixWorldAutoUpdate) {
    return { position: node.position.toArray() as Trs['position'],
      quaternion: node.quaternion.toArray() as Trs['quaternion'], scale: node.scale.toArray() as Trs['scale'] };
  }
  _local.copy(node.matrixWorld);
  if (node.parent) _local.premultiply(_parentInv.copy(node.parent.matrixWorld).invert());
  _local.decompose(_p, _q, _s);
  return { position: _p.toArray() as Trs['position'], quaternion: _q.toArray() as Trs['quaternion'], scale: _s.toArray() as Trs['scale'] };
}

/**
 * The world matrix `node` will have once `op` is applied — without writing it
 * (R6). The executors' rule: the baked parent world times the new local TRS. An
 * op without `scale` keeps the node's scale, including the Unity mirror
 * `(-1, 1, 1)` of exported IKTarget nodes.
 */
export function targetWorldMatrixOf(op: RvTransformNodeOp, node: Object3D, out = new Matrix4(),
  moves?: ReadonlyMap<Object3D, RvTransformNodeOp>): Matrix4 {
  localMatrixAfter(op, node, out);
  // Review round 3 (N2): an ancestor moved in the SAME step counts with its new local
  // transform — the world the node has once the whole step is applied.
  let top: Object3D | null = null;
  for (let a = node.parent; a; a = a.parent) if (moves?.has(a)) top = a;
  if (!top) {
    if (node.parent) out.premultiply(node.parent.matrixWorld);
    return out;
  }
  const chain: Object3D[] = [];
  for (let a = node.parent; a && a !== top.parent; a = a.parent) chain.push(a);
  const m = new Matrix4();
  for (const a of chain) { // nearest ancestor first
    const aop = moves!.get(a);
    if (aop) localMatrixAfter(aop, a, m);
    else { const pose = localPoseOf(a); m.compose(_p.fromArray(pose.position), _q.fromArray(pose.quaternion), _s.fromArray(pose.scale)); }
    out.premultiply(m);
  }
  if (top.parent) out.premultiply(top.parent.matrixWorld);
  return out;
}

/** The local matrix `node` has once `op` is applied (an op without scale keeps the node's scale). */
function localMatrixAfter(op: RvTransformNodeOp, node: Object3D, out: Matrix4): Matrix4 {
  const t = op.transform;
  // Scale first: `localPoseOf` reuses the scratch vectors.
  const scale = t.scale ?? localPoseOf(node).scale;
  _s.fromArray(scale);
  _p.fromArray(t.position);
  _q.fromArray(t.quaternion);
  return out.compose(_p, _q, _s);
}

function jsonClone<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  try { return JSON.parse(JSON.stringify(v)) as T; } catch { return v; }
}

function pathOf(op: RvPrimitiveOp): string | null {
  return 'nodePath' in op && typeof op.nodePath === 'string' ? op.nodePath : null;
}

/**
 * Capture what `op` can change, now, bound to the node OBJECT (review 2, finding
 * 1). The restore puts the captured state back: through the op's own inverse
 * (schema re-apply, placement overrides, reference context) while the path still
 * names that node; directly on the captured node when the path names another
 * node by now (a replaced model is never touched). Other kinds: their inverse.
 */
export function captureBefore(executor: RvExecutor, op: RvPrimitiveOp): () => Promise<void> {
  const path = pathOf(op);
  const node = path ? executor.resolveNode?.(path) ?? null : null;
  if (!node || !path) return () => executor.applyInverse(op);
  const same = (): boolean => executor.resolveNode?.(path) === node;
  if (op.kind === 'transformNode') {
    const pose = localPoseOf(node);
    const scaled = !!(op.transform.scale || op.prev.scale);
    const prev = { position: pose.position, quaternion: pose.quaternion, ...(scaled ? { scale: pose.scale } : {}) };
    return async () => {
      if (same()) { await executor.applyInverse({ ...op, prev }); return; }
      applyLocalPose(node, prev.position, prev.quaternion);
      if (prev.scale) { node.scale.fromArray(prev.scale); node.updateMatrix(); }
      refreshWorldMatricesDeep(node);
    };
  }
  if (op.kind === 'setField' || op.kind === 'unsetField') {
    const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    const block = rv?.[op.componentType];
    const has = !!block && Object.prototype.hasOwnProperty.call(block, op.fieldName);
    const before = has ? jsonClone(block![op.fieldName]) : undefined;
    const restore: RvSetFieldOp = {
      id: op.id, ts: op.ts, schemaV: 1, kind: 'setField', nodePath: op.nodePath,
      componentType: op.componentType, fieldName: op.fieldName, value: undefined, prev: before,
    };
    return async () => {
      if (same()) { await executor.applyInverse(restore); return; }
      const live = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
      const cur = live?.[op.componentType];
      if (!live || !cur) return;
      const next = { ...cur };
      if (has) next[op.fieldName] = before; else delete next[op.fieldName];
      live[op.componentType] = next;
    };
  }
  return () => executor.applyInverse(op);
}

/**
 * The STRICT scene apply of one child (S1): the work of the scene executor's
 * `applyForward`, but a failure rejects instead of being logged, and a node that
 * is not there is a failure, not a stale op to tolerate. The signal wave is the
 * caller's. Every existing apply, undo, redo and replay keeps the tolerant form.
 */
export async function sceneForwardStrict(viewer: RVViewer, op: RvScenePrimitiveOp): Promise<void> {
  if ((op.kind === 'transformNode' || op.kind === 'setField' || op.kind === 'unsetField') && !viewer.registry?.getNode(op.nodePath)) {
    throw new Error(`[scene-edits] node not found: ${op.nodePath}`);
  }
  if (op.kind === 'setField' || op.kind === 'unsetField') {
    const guard = placementOpGuard(viewer, op, false);
    if (guard && await guard) return;
  }
  await applyPrimitiveForward(op, { viewer });
}

/**
 * Expand `op` by its participants; null = nothing participates (the plain path).
 */
export function expandTransforms(host: TransformCommitHost, op: RvOp, recheck: () => void): ExpandedTransformEdit | null {
  const resolve = host.executor.resolveNode?.bind(host.executor);
  if (!resolve) return null;
  const children: readonly RvPrimitiveOp[] = op.kind === 'composite' ? op.ops : [op];
  const moves: Array<{ op: RvTransformNodeOp; node: Object3D; matches: TransformCommitMatch[] }> = [];
  const allMoves = new Map<Object3D, RvTransformNodeOp>();
  for (const child of children) {
    if (child.kind !== 'transformNode') continue;
    const node = resolve(child.nodePath);
    if (node) allMoves.set(node, child);
    const matches = node ? transformCommitMatchesOn(node) : null;
    if (node && matches) moves.push({ op: child, node, matches });
  }
  if (moves.length === 0) return null;
  for (const move of moves) {
    // plan-2592 K11: a placement-carried move keeps its stored values; nothing to wait for.
    if (isPlacementCarried(move.op)) continue;
    for (const m of move.matches) {
      if (m.participant || !m.declaration) continue;
      if (m.declaration.feature) void host.executor.atomicViewer?.().features?.ensure?.(m.declaration.feature, `component:${m.type}`)?.catch?.(() => undefined);
      throw new TransformCommitRefusal(m.declaration.loadingReason);
    }
  }
  const added: RvPrimitiveOp[] = [];
  for (const move of moves) {
    for (const m of move.matches) {
      // plan-2592 K11: a placement-carried move whose participant is not loaded adds nothing.
      if (!m.participant) continue;
      let produced: readonly RvPrimitiveOp[];
      host.enterExpand();
      try {
        produced = m.participant!.expand({
          node: move.node, path: move.op.nodePath, op: move.op, composite: children,
          lineage: host.mode, targetWorld: targetWorldMatrixOf(move.op, move.node, undefined, allMoves),
        });
      } finally { host.leaveExpand(); }
      if (typeof (produced as unknown as { then?: unknown })?.then === 'function') {
        void (produced as unknown as Promise<unknown>).catch?.(() => undefined);
        throw new TransformCommitRefusal(`The transform-commit participant of ${m.type} must be synchronous — compute before the edit, then commit finished values`);
      }
      for (const extra of produced) {
        if (extra.kind !== 'setField' && extra.kind !== 'unsetField') {
          throw new Error(`A transform-commit participant (${m.type}) may only add field writes, not ${extra.kind}`);
        }
        added.push(extra);
      }
    }
  }
  recheck();
  if (added.length === 0 && op.kind !== 'composite') return null;
  return finish(host, op, children, added, moves[0].node.name, recheck);
}

function finish(host: TransformCommitHost, op: RvOp, children: readonly RvPrimitiveOp[],
  added: RvPrimitiveOp[], firstName: string, recheck: () => void): ExpandedTransformEdit {
  const all = [...children, ...added];
  const entry = added.length === 0 ? op
    : makeComposite(host.mode, op.kind === 'composite' ? (op.label ?? 'Move') : `Move ${firstName || 'object'}`,
      all, op.kind === 'composite' ? op.meta : undefined);
  if (entry !== op) host.checkGuards(entry);
  return { entry, apply: (beforePrimitive) => applyAtomic(host, all, recheck, beforePrimitive) };
}

/**
 * Apply `children` all or nothing — see the module doc (R1/S1). The caller's
 * abort/identity check runs before EVERY child and is the execution guard of
 * each child; a final check after the last child still compensates.
 */
export async function applyAtomic(host: TransformCommitHost, children: readonly RvPrimitiveOp[], recheck: () => void = () => {},
  beforePrimitive?: (op: RvPrimitiveOp) => void): Promise<void> {
  const ex = host.executor;
  const check = (): void => { if (host.isDisposed()) throw new Error('The document was closed'); recheck(); };
  const run = async (): Promise<void> => {
    const restores: Array<() => Promise<void>> = [];
    for (let i = 0; i <= children.length; i++) {
      const child = children[i];
      let restore: (() => Promise<void>) | null = null;
      try {
        check();
        if (!child) break; // the final check: an abort after the last child still compensates
        restore = captureBefore(ex, child);
        beforePrimitive?.(child); // plan-2599 K5: the owner as this child executes
        setOpExecutionGuard(child, check);
        try { await strictForward(host, child); } finally { setOpExecutionGuard(child); }
        restores.push(restore);
      } catch (e) {
        await compensate(host, restore, restores);
        throw e;
      }
    }
  };
  // One signal catalog wave for all children.
  const store = ex.atomicViewer?.().signalStore;
  beginSignalSyncWave(store);
  try { await run(); } finally { endSignalSyncWave(store); }
}

/**
 * The strict apply of one child (S1): a missing target is a failure in EVERY
 * routing (the asset executor tolerates it); an asset-routed primitive already
 * rejects on failure; a scene-routed one goes through {@link sceneForwardStrict}.
 */
export async function strictForward(host: TransformCommitHost, op: RvPrimitiveOp): Promise<void> {
  const ex = host.executor;
  if ((op.kind === 'transformNode' || op.kind === 'setField' || op.kind === 'unsetField') && ex.resolveNode && !ex.resolveNode(op.nodePath)) {
    throw new Error(`[rv-document] node not found: ${op.nodePath}`);
  }
  if (ex.forwardStrict) return ex.forwardStrict(op);
  const viewer = ex.atomicViewer?.();
  if (!viewer || resolveOpTarget(op, host.mode) === 'asset') return ex.applyForward(op);
  return sceneForwardStrict(viewer, op as RvScenePrimitiveOp);
}

/** The failed child first, then the applied ones newest first — each from its own capture. */
async function compensate(host: TransformCommitHost, restoreFailed: (() => Promise<void>) | null,
  restores: ReadonlyArray<() => Promise<void>>): Promise<void> {
  host.pauseNotify(true);
  try {
    if (restoreFailed) {
      try { await restoreFailed(); } catch (e) { console.error('[rv-document] restoring a failed step failed:', e); }
    }
    for (let i = restores.length - 1; i >= 0; i--) {
      try { await restores[i](); } catch (e) {
        console.error('[rv-document] compensating an atomic edit failed — the scene may be inconsistent:', e);
      }
    }
  } finally {
    host.pauseNotify(false);
  }
}
