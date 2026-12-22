// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-out-of-tree — the scene lineage's state OUTSIDE tree and log
 * (plan-2343 Phase 2). Its own module so the scene executors stay a leaf that
 * tests can mock with the four functions they always had.
 */

import type { SetCameraOp } from './rv-scene-edits';
import type { RvSceneOp, RvScenePrimitiveOp } from '../../ops/rv-unified-ops';
import type { RVViewer } from '../../rv-viewer';
import { saveStartPos, clearStartPos } from '../camera-startpos-store';
import { viewerModelKey } from '../../engine/rv-model-key';

/** What the out-of-tree writers need. */
export interface OutOfTreeContext {
  viewer: Pick<RVViewer, 'pendingModelUrl' | 'currentModelUrl'>;
}

/**
 * plan-2343 Phase 2: the part of `op` that lives OUTSIDE the tree and the log.
 *
 * An undo/redo by recompose rebuilds the tree from the log instead of running
 * the inverse, so state the inverse would have written elsewhere has to be
 * moved on its own. Today that is `setCamera`'s localStorage start position
 * (`'forward'` writes `preset`, `'inverse'` writes `prev`, `null` = cleared).
 * `setSceneSetting` (plan-2330 part 2) needs nothing here: its live state is the
 * root's `SceneSettings` block, which the reload bakes from the moved log, and the
 * store's `_settings` is the value BEFORE the log, which no undo/redo changes.
 *
 * Composites run forward in order and inverse in reverse order, like
 * `applyInverseInWave` (rv-scene-executors.ts). A child that throws first takes the children
 * already handled back (opposite direction, reverse order), then rethrows, so
 * the caller's rollback starts from untouched out-of-tree state. Unlike the
 * forward/inverse executors this does NOT swallow errors.
 */
export function applyOutOfTree(op: RvSceneOp, dir: 'forward' | 'inverse', ctx: OutOfTreeContext): void {
  const leaves: SetCameraOp[] = [];
  collectOutOfTree(op, leaves);
  if (leaves.length === 0) return;
  if (dir === 'inverse') leaves.reverse();
  const done: SetCameraOp[] = [];
  try {
    for (const leaf of leaves) {
      writeCameraStart(leaf, dir, ctx);
      done.push(leaf);
    }
  } catch (e) {
    const back = dir === 'forward' ? 'inverse' : 'forward';
    for (let i = done.length - 1; i >= 0; i--) {
      try { writeCameraStart(done[i], back, ctx); } catch { /* best effort */ }
    }
    throw e;
  }
}

function collectOutOfTree(op: RvSceneOp | RvScenePrimitiveOp, out: SetCameraOp[]): void {
  if (op.kind === 'composite') {
    for (const child of op.ops) collectOutOfTree(child as RvScenePrimitiveOp, out);
    return;
  }
  if (op.kind === 'setCamera') out.push(op);
}

/** One start-position write; throws when storage refuses it. */
function writeCameraStart(op: SetCameraOp, dir: 'forward' | 'inverse', ctx: OutOfTreeContext): void {
  const key = viewerModelKey(ctx.viewer);
  if (!key) return;
  const value = dir === 'forward' ? op.preset : op.prev;
  if (value) {
    if (!saveStartPos(key, value)) throw new Error(`The camera start position of '${key}' could not be stored.`);
  } else clearStartPos(key);
}
