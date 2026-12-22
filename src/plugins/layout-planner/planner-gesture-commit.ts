// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { makeSceneComposite } from '../../core/ops/rv-unified-ops';
import type { TransformPlacementOp } from '../../core/hmi/scene/rv-scene-edits';
import { getSceneStore } from '../../core/hmi/scene/scene-store-singleton';

/** History label of one planner gesture over `count` placements (2543a). */
export function placementGestureLabel(count: number): string {
  return count === 1 ? 'Move object' : `Move ${count} objects`;
}

/** Record one gesture, including a single member, without coalescing across gestures.
 * Callers retain the direct store write and autosave when no SceneStore exists.
 * The planner's own drags go through its placement-transform channel (plan-2592),
 * which records the same composite as the payload of one job; this direct form is
 * the fallback for members without a placement record. */
export function commitPlacementGesture(ops: TransformPlacementOp[]): void {
  if (ops.length === 0) return;
  const sceneStore = getSceneStore();
  if (!sceneStore) return;
  void sceneStore.applyOp(makeSceneComposite(placementGestureLabel(ops.length), ops));
}
