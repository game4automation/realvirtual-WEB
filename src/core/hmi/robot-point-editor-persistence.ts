// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * The ONE way the point editor stores a moved path point (plan-2516: the two
 * former copies, here and in `rv-ik-target-edit-external.ts`, are this function).
 *
 * The move goes to the document as ONE composite — transform, the angles the
 * editor solved live (`AxisPos`, empty = not taught) and on a rail robot the
 * rail value — through `RvDocument.applyOp`, the entry every move of a point
 * shares. The editor's own angles are in the step, so the transform-commit
 * participant adds nothing (no second solve) and the step is applied
 * atomically.
 */
import type { IKEditCandidate as Candidate } from '../engine/rv-external-axis-types';
import { externalAxisHooks } from '../engine/rv-external-axis-link';
import { resolveAxisPositions } from '../engine/rv-axis-angle-utils';
import { getSceneStore } from './scene/scene-store-singleton';
import { freshOpId } from './scene/rv-scene-edits';
import { enqueueDocumentEdit } from './rv-bind-queue';
import { makeSceneComposite, type RvScenePrimitiveOp, type RvTransformNodeOp } from '../ops/rv-unified-ops';
import { robotDocumentWriter } from './robot-document-writer';
import { pointEditorDocument } from '../engine/rv-robot-point-editor';
import { sharedPointMove } from './robot-point-transform-participant';
import type { RVViewer } from '../rv-viewer';

/** Label of a point move in the history. */
export const POINT_MOVE_LABEL = 'Move path point';

/**
 * Queue the move of `c.node` (its CURRENT local pose) with its angles and, when
 * `railMm` is given, its rail value — one undo step. `allowed` is checked again
 * when the queued job runs; a refused job writes nothing. Resolves true when the
 * step was stored — or when there is no document at all (a live-only session
 * keeps the pose, as it always did) — false when the gesture was no longer valid
 * or the node has no path in an open document (nothing can be stored: the pose
 * goes back), and rejects when the document refused the step.
 */
export function persistPointMove(c: Candidate, nodePath: string | null | undefined,
  prevPos: [number, number, number], prevQuat: [number, number, number, number],
  angles: readonly number[] | null, railMm: number | null, allowed: () => boolean, viewer?: RVViewer): Promise<boolean> {
  if (c.kind === 'adapter') return Promise.resolve(false);
  // plan-2520 Phase 3: in the asset editor the move belongs to the asset
  // document (its history, its save), never to the project's SceneStore.
  const writer = viewer && robotDocumentWriter(viewer);
  if (writer?.persistence === 'asset') return persistPointMoveToAsset(writer, c, nodePath, prevPos, prevQuat, angles, railMm, allowed);
  const store = getSceneStore();
  if (!store) return Promise.resolve(allowed());
  if (!nodePath) return Promise.resolve(false);
  const n = c.node;
  // NO `scale` — and that is the load-bearing part, not an omission. An
  // IKTarget exported from Unity ships `scale (-1,1,1)`; the absent scale is
  // what routes this op to the frozen-safe scene path, which writes position
  // and rotation and leaves the mirror alone.
  const tOp: RvTransformNodeOp = {
    id: freshOpId(), ts: Date.now(), schemaV: 1,
    kind: 'transformNode', nodePath,
    transform: {
      position: [n.position.x, n.position.y, n.position.z],
      quaternion: [n.quaternion.x, n.quaternion.y, n.quaternion.z, n.quaternion.w],
    },
    prev: { position: [...prevPos], quaternion: [...prevQuat] },
  };
  const raw = (n.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKTarget'];
  // The AxisPos op is written unconditionally — an unreachable pose stores an
  // EMPTY array, which is what makes the undo step whole: redoing the move
  // and undoing it both restore the matching angle set.
  const ops: RvScenePrimitiveOp[] = [tOp, {
    id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setField',
    nodePath, componentType: 'IKTarget', fieldName: 'AxisPos',
    value: angles ? [...angles] : [], prev: raw?.['AxisPos'],
  }];
  if (railMm !== null) ops.push({
    id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setField',
    nodePath, componentType: 'IKTarget', fieldName: 'ExternalAxisPos',
    value: railMm, prev: raw?.['ExternalAxisPos'],
  });
  const step = makeSceneComposite(POINT_MOVE_LABEL, ops);
  return enqueueDocumentEdit(store, async () => {
    if (!allowed()) return false;
    // Finding 2: the gesture's validity is rechecked inside the document queue too
    // (before and while the step applies), not only when the job starts.
    await store.applyOp(step, { isCurrent: allowed });
    return true;
  });
}

function persistPointMoveToAsset(writer: NonNullable<ReturnType<typeof robotDocumentWriter>>, c: Candidate,
  nodePath: string | null | undefined, prevPos: [number, number, number], prevQuat: [number, number, number, number],
  angles: readonly number[] | null, railMm: number | null, allowed: () => boolean): Promise<boolean> {
  if (c.kind === 'adapter' || !nodePath) return Promise.resolve(false);
  const n = c.node;
  const raw = (n.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKTarget'];
  const prevAxis = raw?.['AxisPos'], prevRail = raw?.['ExternalAxisPos'];
  let stored = false;
  // One asset transaction = one undo step; the writer keeps the authored scale
  // (mirrored Unity targets) because asset transforms are complete.
  return writer.withTransaction(POINT_MOVE_LABEL, async () => {
    if (!allowed()) return;
    await writer.setTransform(nodePath,
      { position: [n.position.x, n.position.y, n.position.z], quaternion: [n.quaternion.x, n.quaternion.y, n.quaternion.z, n.quaternion.w] },
      { position: [...prevPos], quaternion: [...prevQuat] });
    await writer.setField(nodePath, 'IKTarget', 'AxisPos', angles ? [...angles] : [], prevAxis);
    if (railMm !== null) await writer.setField(nodePath, 'IKTarget', 'ExternalAxisPos', railMm, prevRail);
    stored = true;
  }).then(() => stored);
}

/** The point editor's persist port: a rail robot goes through the rail adapter, which calls {@link persistPointMove}. */
export function persistPointPose(c: Candidate, nodePath: string | null | undefined,
  prevPos: [number, number, number], prevQuat: [number, number, number, number], angles: readonly number[] | null,
  candidates: () => readonly Candidate[], allow: (current: Candidate) => boolean, refuse: () => void, viewer?: RVViewer): Promise<boolean> {
  if (c.kind === 'adapter') return Promise.resolve(false);
  // Scene-ready/reload can replace the candidate wrapper before this job runs.
  // Revalidate the same live point, robot and path; never redirect a queued edit.
  const allowed = (): boolean => {
    const current = candidates().find(n => n.kind !== 'adapter' && n.node === c.node && n.robot === c.robot && n.target === c.target && n.ikPath === c.ikPath);
    // plan-2520 R2-4: with a viewer (the live editor) the test-run document lock
    // refuses like teach does; the port alone keeps plan-2516's contract.
    return (!viewer || !pointEditorDocument.refusal()) && !!current && allow(current);
  };
  if (!allowed()) return Promise.resolve(false);
  if (sharedPointMove(viewer?.registry, c.node, nodePath ?? c.node.name)) {
    c.target.AxisPos = [];
    // Several robots cannot supply one joint/rail solution. Keep the authored
    // rail, also in live-only sessions, and bypass the per-robot rail adapter.
    return persistPointMove(c, nodePath, prevPos, prevQuat, null, null, allowed, viewer);
  }
  const rail = externalAxisHooks()?.targetEdit?.persist(c, nodePath, prevPos, prevQuat, angles, allowed, viewer);
  if (rail) return rail;
  const normalized = angles ? resolveAxisPositions(angles, c.drives, [], angles) : null;
  if (angles && !normalized) { refuse(); return Promise.resolve(false); }
  return persistPointMove(c, nodePath, prevPos, prevQuat, normalized, null, allowed, viewer);
}
