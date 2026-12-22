// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RvDocument } from '../ops/rv-document';
import type { RvOp } from '../ops/rv-unified-ops';
import { robotReachCacheFor } from '../engine/rv-robot-reach-cache';
import { getActiveAssetContext, subscribeActiveAsset } from '../editor/active-asset-store';
import { getSceneStore } from './scene/scene-store-ref';

/** Replay-only settings do not change geometric reachability (plan-2459 2.7/6).
 * Interpolation selects the checked collision segment; blend edits invalidate conservatively. */
function geometricField(component: string, field: string): boolean {
  if (component === 'IKPath') return field === 'Path' || field === 'RobotIK';
  if (component === 'IKTarget') return !/^(?:SpeedToTarget|LinearSpeedToTarget|LinearAcceleration|WaitForSeconds|WaitForSignal)$/.test(field);
  // Limits, rig geometry, TCP, rail and collision-role edits can change the answer.
  return !/^(?:TargetSpeed|Acceleration|Jerk|SpeedOverride|UseAcceleration|SmoothAcceleration)$/.test(field);
}
function geometricOp(op: RvOp): boolean {
  if (op.kind === 'composite') return op.ops.some(geometricOp);
  if (op.kind === 'setField' || op.kind === 'unsetField') return geometricField(op.componentType, op.fieldName);
  return /^(?:transformNode|transformPlacement|addPlacement|removePlacement|addNode|removeNode|createNode|deleteNode|renameNode|reparentNode|addComponent|removeComponent|addConnection|removeConnection|replaceNodeGeometry)$/.test(op.kind);
}

const documentObservers = new WeakMap<RVViewer, () => void>();
/** Dispatch may precede the first hover after a document store was attached. */
export function observeRobotReachDocument(viewer: RVViewer): void { documentObservers.get(viewer)?.(); }

/** Event-only, conservatively invalidates checked occurrences across the scene.
 * No scene scan, polling, timer or solver. All listeners belong to the feature lifecycle. */
export function watchRobotReachCache(viewer: RVViewer, changed: () => void) {
  const cache = robotReachCacheFor(viewer);
  let dragging = false, dragInvalidated = false;
  const invalidate = () => {
    if (dragging && dragInvalidated) return;
    if (dragging) dragInvalidated = true;
    cache.invalidate();
  };
  let root = viewer.currentModelRoot, document: RvDocument | undefined, offDocument: (() => void) | undefined;
  const observeDocument = () => {
    const asset = getActiveAssetContext();
    const next = asset?.viewer === viewer ? asset.doc.document : getSceneStore()?.document;
    if (next === document) return;
    offDocument?.(); document = next;
    if (!document) return;
    const observed = document;
    let previousTop = observed.ops[observed.opCount - 1], geometric = false;
    // History evidence covers same-length coalescing and undo without scanning the log.
    const offHistory = observed.onHistoryChange(change => {
      const nextTop = observed.ops[observed.opCount - 1];
      if (change.kind === 'replace' || change.kind === 'rollback') geometric = true;
      else {
        const changedOp = change.kind === 'undo' ? previousTop : nextTop;
        geometric ||= !!changedOp && geometricOp(changedOp);
        if (change.kind === 'coalesce') geometric ||= !!previousTop && geometricOp(previousTop);
      }
      previousTop = nextTop;
    });
    const offCommit = observed.attachCommitHook(() => {
      cache.prune(viewer.scene ?? viewer.currentModelRoot);
      const dirty = geometric; geometric = false;
      if (dirty) invalidate();
    });
    offDocument = () => { offHistory(); offCommit(); };
  };
  const reset = () => { dragging = dragInvalidated = false; cache.clear(); offDocument?.(); offDocument = undefined; document = undefined; root = viewer.currentModelRoot; };
  const offs = [cache.subscribe(changed), subscribeActiveAsset(() => { invalidate(); observeDocument(); }),
    viewer.on('model-cleared', reset), viewer.on('model-loaded', () => { if (root !== viewer.currentModelRoot) reset(); }),
    viewer.on('component-field-changed', e => { if (geometricField(e.componentType, e.fieldName)) invalidate(); }),
    viewer.on('layout-drag-start', () => { dragging = true; dragInvalidated = false; }),
    viewer.on('layout-drag-tick', () => { dragging = true; invalidate(); }),
    viewer.on('layout-drag-end', () => { dragging = dragInvalidated = false; invalidate(); })];
  for (const event of ['component-reloaded', 'editor-structure-changed', 'layout-content-added', 'layout-content-removed',
    'placements-materialized', 'layout-transform-update', 'drives-changed'] as const) offs.push(viewer.on(event, invalidate));
  observeDocument();
  documentObservers.set(viewer, observeDocument);
  return { observeDocument, dispose() {
    if (documentObservers.get(viewer) === observeDocument) documentObservers.delete(viewer);
    for (const off of offs) off(); offDocument?.(); cache.clear();
  } };
}
