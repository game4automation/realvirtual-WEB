// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVDrive } from './rv-drive';
import type { RVIKPath } from './rv-ik-path';
import { axisOwnerLabel, subscribeAxisOwnership } from './rv-axis-ownership';
import { clearProblem, reportProblem } from '../hmi/problems-store';

const watchers = new WeakMap<RVIKPath, { drives: readonly RVDrive[]; off(): void }>();
const reports = new Map<string, RVIKPath>();

/** Event-only reconciliation: always read the latest flag, never replay a captured
 * pause. A resume/cancel/dispose before import resolves therefore cannot report
 * a stale warning. Repeated import callbacks reconcile the same current state.
 * Subscribe only while paused; remaining-owner views live here, outside core. */
export function updatePauseReport(path: RVIKPath, nodePath: string, drives: readonly RVDrive[]): void {
  const id = `ikpath-paused-by-claim:${nodePath}`;
  const previous = watchers.get(path);
  if (previous && (!path.claimPaused || previous.drives !== drives)) {
    previous.off();
    watchers.delete(path);
  }
  if (!path.claimPaused) {
    path.pausedBy = null;
    // A retired path's pending callback must not clear its replacement's entry.
    if (reports.get(id) === path) {
      reports.delete(id);
      clearProblem(id);
    }
    return;
  }
  if (!watchers.has(path)) {
    watchers.set(path, { drives, off: subscribeAxisOwnership(() => updatePauseReport(path, nodePath, drives)) });
  }
  const labels = new Set<string>();
  for (const drive of drives) {
    const label = axisOwnerLabel(drive);
    if (label !== null) labels.add(label);
  }
  const reason = `Paused: ${[...labels].join('; ')}; continues at MC_GroupDisable or stop.`;
  if (reason === path.pausedBy && reports.get(id) === path) return;
  path.pausedBy = reason;
  reports.set(id, path);
  console.warn(`[RVIKPath] "${path.node.name}" paused: ${reason}`);
  reportProblem({ id, code: 'ikpath-paused-by-claim', severity: 'warning',
    title: 'IKPath paused by axis owner', detail: reason, nodePath, componentType: 'IKPath' });
}
