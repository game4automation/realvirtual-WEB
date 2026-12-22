// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { clearProblem, clearProblemsWhere, reportProblem } from '../hmi/problems-store';
import { assertRigidPlacementFrame, type PlacementFrameCheck } from './rv-rigid-frame';

/** A rejected operation is diagnostic only; it never creates a document op. */
export function reportSnapFrameRefusal(part: string, snap: Object3D, check: Exclude<PlacementFrameCheck, { ok: true }>): string {
  const reason = `Cannot attach "${part}" to snap "${snap.name}": resulting placement world frame is ${check.reason} (scale ${check.scale.join(', ')}).`;
  reportProblem({ id: `snap-frame:${snap.uuid}`, code: 'snap-target-scaled', severity: 'error',
    title: 'Snap attachment refused', detail: reason });
  return reason;
}

/** Read-only registration/load diagnosis: keep the saved transform and relation verbatim. */
export function reportLegacyPlacementFrame(root: Object3D, id: string): void {
  root.updateWorldMatrix(true, false);
  const check = assertRigidPlacementFrame(root.matrixWorld);
  const problemId = `placement-frame:${id}`;
  if (check.ok) { clearProblem(problemId); return; }
  // Static placements may be scaled; only mechanisms require a rigid frame.
  let hasMechanism = false;
  root.traverse(node => {
    const components = node.userData.realvirtual;
    if (components?.Drive || components?.RobotIK || components?.AssetSocket) {
      hasMechanism = true;
    }
  });
  if (!hasMechanism) {
    clearProblem(problemId);
    return;
  }
  reportProblem({ id: problemId, code: 'placement-frame-scaled', severity: 'warning',
    title: 'Placement has a non-rigid frame',
    detail: `Placement "${root.name}" has world scale ${check.scale.join(', ')} (${check.reason}); remove and attach again.` });
}

export function clearLegacyPlacementFrame(id: string): void { clearProblem(`placement-frame:${id}`); }
export function clearSnapFrameRefusal(snap: Object3D): void { clearProblem(`snap-frame:${snap.uuid}`); }

export function clearPlannerFrameProblems(): void {
  clearProblemsWhere(p => p.code === 'snap-target-scaled' || p.code === 'placement-frame-scaled');
}
