// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';

vi.mock('../src/core/engine/rv-ik-authoring', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-authoring')>();
  return { ...actual, solveRobotToWorldPose: vi.fn(actual.solveRobotToWorldPose) };
});
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(dispose => dispose());
  releaseAllAxes(); ikEditStore.clear(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.mocked(solveRobotToWorldPose).mockClear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it.each([undefined, false, true])('normalisation refusal stores an empty angle set only with the explicit flag: %s', async store => {
  const r = robotEditorRig(); disposers.push(r.dispose);
  Object.assign(r.viewer, { markRenderDirty() {}, markShadowsDirty() {} });
  const { robot, target, drives } = r.robots[0];
  const solved = solveRobotToWorldPose(robot, target.node.matrixWorld, target.AxisPos);
  // Isolate the second validation boundary: a solve returned angles, but the
  // drive no longer accepts their representation when the command normalises.
  Object.assign(drives[0], { UseLimits: true, LowerLimit: -5, UpperLimit: 5 });
  const invalid = target.AxisPos.map((value, i) => i === 0 ? 45 : value);
  // A legal cold branch would rescue the move. Both passes must fail normalisation here.
  const rejected = { ...solved, reachable: true, angles: invalid, solutions: [invalid] };
  const solve = vi.mocked(solveRobotToWorldPose).mockClear();
  solve.mockReturnValueOnce(rejected).mockReturnValueOnce(rejected);
  const tools = new McpRobotTools(() => r.viewer, { registerCommands: false });
  const before = target.node.position.toArray(), path = r.registry.getPathForNode(target.node)!;
  const position = [0.25, 0.3, 0.4];
  const result = JSON.parse(await tools.setTarget(path, JSON.stringify(position), undefined, undefined, true, undefined, store));
  expect(solve.mock.calls.map(call => call[3])).toEqual([undefined, 0]);
  if (store) {
    expect(result).toMatchObject({ ok: true, changed: true, reachable: false });
    expect(result).toMatchObject({ solutions: [], selectedSolution: -1, limitRejectedSolutions: 1 });
    expect(target.node.position.toArray()).toEqual(position);
    expect(target.AxisPos).toEqual([]);
    expect(target.node.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
  } else {
    expect(result).toMatchObject({ ok: false, changed: false, reachable: false, code: 'joint-limits' });
    expect(target.node.position.toArray()).toEqual(before);
    expect(target.AxisPos).not.toEqual([]);
  }
  expect(drives[0].currentPosition).not.toBe(45);
});
