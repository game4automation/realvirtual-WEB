// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sim-step-placement — placed models that carry a step of their own
 * (plan-2330: placements never decide the step). Off the start path: the viewer
 * imports it on use, after the load.
 */

import type { Object3D } from 'three';
import { clearProblemsOfCode, reportProblem } from '../hmi/problems-store';
import {
  reportSimStepInvalid, SIM_STEP_PLACEMENT_IGNORED_CODE, storedSimStepHz, type ModelSimStep,
} from './rv-sim-step';

/** A placed model with a step of its own that differs from the running one. */
export interface PlacementStepConflict {
  readonly name: string;
  readonly hz: unknown;
}

/** Placed models below `root` (root excluded) whose own step differs from `runningHz`. */
export function findPlacementStepConflicts(root: Object3D | null | undefined, runningHz: number): PlacementStepConflict[] {
  const out: PlacementStepConflict[] = [];
  if (!root) return out;
  root.traverse((node) => {
    if (node === root) return;
    const stored = storedSimStepHz(node);
    if (stored === undefined || stored === runningHz) return;
    out.push({ name: node.name || '(unnamed)', hz: stored });
  });
  return out;
}

/** Report (or retire) both step problems; one entry per code, replaced on every call. */
export function reportSimStepProblems(step: ModelSimStep, conflicts: readonly PlacementStepConflict[]): void {
  reportSimStepInvalid(step);
  if (conflicts.length === 0) { clearProblemsOfCode(SIM_STEP_PLACEMENT_IGNORED_CODE); return; }
  const shown = conflicts.slice(0, 5).map((c) => `${c.name} (${JSON.stringify(c.hz)} Hz)`).join(', ');
  const more = conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : '';
  reportProblem({
    id: SIM_STEP_PLACEMENT_IGNORED_CODE, code: SIM_STEP_PLACEMENT_IGNORED_CODE, severity: 'info',
    title: 'Simulation step of a placed model is ignored',
    detail: `Only the main model sets the simulation step (${step.hz} Hz). Placed models with their own step: ${shown}${more}.`,
  });
}