// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointKindRig } from './helpers/point-kind-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotHoverContextOf } from '../src/core/engine/rv-robot-hover-context';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { IKTargetEditCandidate } from '../src/core/engine/rv-external-axis-types';

afterEach(() => { ikEditStore.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('shares the menu path snapshot with registered point kinds and keeps IK priority', () => {
  const r = pointKindRig();
  try {
    const all = vi.spyOn(r.registry, 'getAll');
    let paths: { instance: RVIKPath }[] | undefined;
    const snapshot = () => paths ??= r.registry.getAll<RVIKPath>('IKPath');
    const context = robotHoverContextOf(r.registry, { node: r.node }, snapshot, r.viewer);
    expect(context?.candidate?.adapter).toBe(r.adapter);
    snapshot(); // The same snapshot also serves menu path actions and membership.
    expect(all.mock.calls.filter(([type]) => type === 'IKPath')).toHaveLength(1);
    expect(robotHoverContextOf(r.registry, { node: r.robots[0].target.node }, snapshot, r.viewer)?.point).toBe(r.robots[0].target);
    expect(all.mock.calls.filter(([type]) => type === 'IKPath')).toHaveLength(1);
  } finally { r.dispose(); }
});

it('refreshes the discriminator-bearing stepper fixture after the real solve command', async () => {
  const r = robotEditorRig();
  try {
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    const { robot, path, target } = r.robots[0];
    const branches = [[1, 2, 3, 4, 5, 6], [31, 2, 3, 4, 5, 6]];
    ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
      solveCobot: () => branches.map(angles => ({ angles, reachable: true })) });
    r.select(r.registry.getPathForNode(target.node)!);
    const probe = r.plugin as unknown as {
      active: IKTargetEditCandidate; _activeSolutionIdx: number;
      refreshStepperSolutions(c: IKTargetEditCandidate): void;
      cycleSolution(dir: 1 | -1): Promise<void>;
    };
    probe.active = { kind: 'ik-target', robot, ikPath: path, target, node: target.node, drives: robot.getAxisDrives(), params: robot.getOpwParams() };
    probe.refreshStepperSolutions(probe.active);
    expect(probe._activeSolutionIdx).toBe(0);
    await probe.cycleSolution(1);
    expect(probe._activeSolutionIdx).toBe(1);
    expect(target.AxisPos).toEqual(branches[1]);
  } finally { r.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); }
});
