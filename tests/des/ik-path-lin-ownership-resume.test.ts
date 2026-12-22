// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// LOP #521: an axis-ownership pause in the middle of a LIN leg must resume from the CURRENT TCP,
// not restart the leg at the previous target (the TCP used to jump back).

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Quaternion, Vector3 } from 'three';
import { claimAxes, releaseAxes } from '../../src/core/engine/rv-axis-ownership';
import { chainFk, createChainFkResult, orientationErrorDeg, positionErrorMm } from '../../src/core/engine/rv-robot-fk';
import { solveFrameFor, targetPoseInBase } from '../../src/core/engine/rv-ik-solver';
import { ikWorld, IKProSolverUnavailable, type IKWorld } from './continuation-ik-world';

const TICK = 0.25; // coarse grid of the scene world, only used to reach the middle of the leg
const DT = 1 / 30; // the fixed tick the viewer applies per _tickOnce (measured: 100 mm/s moves 3.33 mm per tick)
const LIN_SPEED_MM_S = 100; // continuation-ik-world authoring

function tcpOf(w: IKWorld, out = createChainFkResult()) {
  const chain = w.path.robot!.getJointChain()!;
  return chainFk(chain, w.drives.map(d => d.currentPosition), out).tcp;
}

type LinState = { _linActive: boolean; _linPos: number; _linDist: number };

/**
 * Coarse-step into the leg until it is 40-60 % done (clearly away from its start), then hand back real fixed ticks:
 * the ownership pause and the resume run at the production dt. */
function reachMidLeg(w: IKWorld) {
  const lin = w.path as unknown as LinState;
  let t = 0;
  while (!(lin._linActive && lin._linPos / lin._linDist >= 0.4)) {
    t += TICK; w.step(t);
    if (t > 40) throw new Error('LIN leg never reached 40 %');
  }
  expect(lin._linPos / lin._linDist, 'mid-leg fraction').toBeLessThan(0.6);
  expect(lin._linPos * 1000, 'TCP progressed [mm]').toBeGreaterThan(30);
  return { lin, tick: (w.v as unknown as { _tickOnce(dt: number): void })._tickOnce.bind(w.v) };
}

describe('IKPath LIN resume after an axis-ownership pause (LOP #521)', () => {
  let unavailable: string | undefined;
  beforeAll(async () => {
    try { const w = await ikWorld({ solver: true }); w.dispose(); }
    catch (error) {
      if (!(error instanceof IKProSolverUnavailable)) throw error;
      unavailable = error.message; console.warn(unavailable);
    }
  }, 180_000);
  beforeEach(ctx => { if (unavailable) ctx.skip(unavailable); });

  it('keeps the TCP continuous when the leg resumes', async () => {
    const w = await ikWorld({ solver: true });
    const owner = { name: 'LOP 521 foreign axis owner' };
    try {
      const { lin, tick } = reachMidLeg(w);
      const target = w.path.CurrentTarget!;

      claimAxes(w.drives, owner);
      for (let i = 0; i < 5; i++) tick(DT); // paused: nothing moves
      const parked = tcpOf(w);
      releaseAxes(owner);

      // Each resumed step may move at most one normal LIN step (speed * dt) plus a small margin.
      const maxStepMm = LIN_SPEED_MM_S * DT * 1.5, maxStepDeg = 0.5;
      let prevPos = [...parked.pos] as typeof parked.pos, prevQuat = [...parked.quat] as typeof parked.quat;
      let ended = false;
      for (let i = 0; i < 2000 && !ended; i++) {
        tick(DT);
        if (!lin._linActive) { ended = true; break; } // the leg ended; the next segment is a different motion
        const tcp = tcpOf(w);
        const dMm = positionErrorMm(tcp.pos, prevPos), dDeg = orientationErrorDeg(tcp.quat, prevQuat);
        expect(dMm, `TCP step ${i} after resume [mm]`).toBeLessThanOrEqual(maxStepMm);
        expect(dDeg, `TCP orientation step ${i} after resume [deg]`).toBeLessThanOrEqual(maxStepDeg);
        prevPos = [...tcp.pos] as typeof tcp.pos; prevQuat = [...tcp.quat] as typeof tcp.quat;
      }
      expect(ended, 'the resumed leg ends').toBe(true);

      // The resumed leg arrives at the target pose.
      const robot = w.path.robot!;
      const p = [0, 0, 0] as [number, number, number], q = [0, 0, 0, 1] as [number, number, number, number];
      targetPoseInBase(robot.node.matrixWorld, target.node.matrixWorld, p, q, solveFrameFor(robot.WristType, robot.getJointChain()));
      const end = tcpOf(w);
      expect(positionErrorMm(end.pos, p), 'end position error [mm]').toBeLessThan(1);
      expect(orientationErrorDeg(end.quat, q), 'end orientation error [deg]').toBeLessThan(0.5);
      expect(w.runs.filter(e => e.type === 'lin-fallback')).toEqual([]);
    } finally { releaseAxes(owner); w.dispose(); }
  }, 180_000);

  it('a refused resume (end pose unreachable) drops the stale LIN leg and replays the target in joint space', async () => {
    const w = await ikWorld({ solver: true });
    const owner = { name: 'LOP 521 foreign axis owner' };
    try {
      const { lin, tick } = reachMidLeg(w);
      const target = w.path.CurrentTarget!;
      claimAxes(w.drives, owner);
      for (let i = 0; i < 5; i++) tick(DT);
      // J0 freezes authored point edits. Refuse the actual frozen endpoint at
      // the solver seam instead: the start check still uses the real solver.
      const internals = w.path as unknown as { solveStep(pos: Vector3, quat: Quaternion): number[] | null };
      const original = internals.solveStep.bind(w.path);
      const solve = vi.spyOn(internals, 'solveStep').mockImplementationOnce(original).mockReturnValueOnce(null);
      try { releaseAxes(owner); }
      finally { solve.mockRestore(); }

      expect(w.runs.filter(e => e.type === 'lin-fallback').map(e => e.reason), 'resume refused the LIN leg').toEqual(['end-unreachable']);
      expect(lin._linActive, 'the paused LIN leg is not kept alive by the refusal').toBe(false);

      // The joint-space replay of the baked AxisPos takes over and reaches it.
      let reached = false;
      for (let i = 0; i < 3000 && !reached; i++) {
        tick(DT);
        reached = target.AxisPos.every((a, k) => Math.abs(w.drives[k].currentPosition - a) < 0.5);
      }
      expect(reached, 'PTP fallback reaches the baked target angles').toBe(true);
    } finally { releaseAxes(owner); w.dispose(); }
  }, 180_000);
});
