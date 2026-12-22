// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a (B2, finding 3) — only the main model decides the step.
 *
 *  - a placed model's own `SceneSettings.fixedTimeStepHz` never reaches the loop;
 *  - if it differs from the running step, ONE Problems entry names the placements
 *    (`sim-step-placement-ignored`), retired when they agree again and on clearModel
 *    (`clearSimStepProblems`, classified `clear-model`);
 *  - the asset root's block is carried to the placement root as a runtime copy
 *    (`carriesToPlacementRoot`), so the placement shows its value; the editor save
 *    drops that copy again (`dropRuntimePlacementStamps`, bake-picking 13).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Group } from 'three';
import {
  clearSimStepProblems, readModelSimStepHz,
  SIM_STEP_PLACEMENT_IGNORED_CODE,
} from '../src/core/engine/rv-sim-step';
import { findPlacementStepConflicts, reportSimStepProblems } from '../src/core/engine/rv-sim-step-placement';
import { getCapabilities } from '../src/core/engine/rv-component-registry';
import { getProblems } from '../src/core/hmi/problems-store';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';

afterEach(() => clearSimStepProblems());

function scene(mainHz: number | undefined, placements: Record<string, number | undefined>) {
  const root = new Group();
  root.name = 'Plant';
  if (mainHz !== undefined) root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: mainHz } };
  for (const [name, hz] of Object.entries(placements)) {
    const p = new Group();
    p.name = name;
    p.userData.realvirtual = hz === undefined ? { SceneSettings: { gridSizeMm: 10 } } : { SceneSettings: { fixedTimeStepHz: hz } };
    root.add(p);
  }
  return root;
}

const ignored = () => getProblems().filter((p) => p.code === SIM_STEP_PLACEMENT_IGNORED_CODE);

describe('placements never decide the step', () => {
  it('lists only placements whose own step differs from the running one', () => {
    const root = scene(250, { A: 250, B: 1000, C: undefined, D: 60 });
    const step = readModelSimStepHz(root);
    expect(step.hz).toBe(250);
    expect(findPlacementStepConflicts(root, step.hz)).toEqual([
      { name: 'B', hz: 1000 }, { name: 'D', hz: 60 },
    ]);
  });

  it('reports one entry naming them, and retires it when they agree', () => {
    const root = scene(undefined, { Press_0: 1000, Press_1: 500 });
    const step = readModelSimStepHz(root);
    reportSimStepProblems(step, findPlacementStepConflicts(root, step.hz));
    expect(ignored()).toHaveLength(1);
    expect(ignored()[0].detail).toContain('Press_0 (1000 Hz)');
    expect(ignored()[0].detail).toContain('60 Hz');
    reportSimStepProblems(step, findPlacementStepConflicts(scene(undefined, { Press_0: 60 }), 60));
    expect(ignored()).toHaveLength(0);
  });

  it('is classified clear-model and leaves with clearSimStepProblems', () => {
    expect(PROBLEM_CODE_CLASSIFICATION['sim-step-placement-ignored']?.retire).toBe('clear-model');
    expect(PROBLEM_CODE_CLASSIFICATION['sim-step-invalid']?.retire).toBe('clear-model');
    const root = scene(undefined, { X: 100 });
    reportSimStepProblems(readModelSimStepHz(root), findPlacementStepConflicts(root, 60));
    expect(ignored()).toHaveLength(1);
    clearSimStepProblems();
    expect(ignored()).toHaveLength(0);
  });

  it('SceneSettings is file-level: carried to the placement root, never a bake claim or boundary', () => {
    expect(getCapabilities('SceneSettings')).toMatchObject({
      claimsNode: false, bake: 'merge', pick: 'none', authorable: false, carriesToPlacementRoot: true,
    });
  });
});
