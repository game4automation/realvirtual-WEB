// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-authoring-external.ts - the authoring solve of a robot with an external axis (plan-2397 Phase 2, 9.6b).
 *
 * `solveRobotToWorldPose` (rv-ik-authoring.ts) calls this through the hooks of `rv-external-axis-link.ts`; it loads
 * with the feature `external-axis` (NF8). The pose is solved in F0 (not relative to the moving base), so the
 * gizmo edit, `ik.target.solve`, `ik.target.set` and the visualizer all get the same answer.
 */

import type { Matrix4 } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { CobotSolveOpts } from './rv-ik-solver';
import { pieperToolTcpRefusal } from './rv-ik-solver';
import type { IkSolveBase, IkSolveOutcome } from './rv-ik-authoring';
import { currentDriveAngles, solverRefusalOutcome } from './rv-ik-authoring';
import { computeExternalAxisFrame, poseInF0 } from './rv-external-axis-frame';
import { externalAxisHooks } from './rv-external-axis-link';
import { externalAxisLimits, externalSolveAvailable } from './rv-external-axis-registry';
import type { ExternalAxisLink } from './rv-external-axis-types';
import type { RVIKTarget } from './rv-ik-target';
import { externalAxisOf } from './rv-external-axis-link';
import { solveRobotToWorldPose } from './rv-ik-authoring';
import type { ExternalAxisWeights } from './rv-ik-external-types';

const _p3: [number, number, number] = [0, 0, 0];
const _q4: [number, number, number, number] = [0, 0, 0, 1];
const _cobotOpts: CobotSolveOpts = {};

export function solveExternalAuthoring(
  robot: RVRobotIK, link: ExternalAxisLink, targetMatrixWorld: Matrix4, seed: readonly number[] | null,
  optsExternal: { mode: 'Fixed' | 'Auto'; valueMm?: number; previousMm?: number } | undefined,
  base: IkSolveBase, wantIndex?: number,
): IkSolveOutcome {
    const external = optsExternal ?? { mode: 'Fixed' as const, valueMm: link.drive.currentPosition };
    const extBase = { ...base, solveFrame: 'chain' as const, externalAxisMode: external.mode,
      externalAxisMm: external.valueMm ?? link.drive.currentPosition };
    const toolRefusal = robot.WristType === 'Spherical' ? pieperToolTcpRefusal(robot) : null;
    if (toolRefusal) return solverRefusalOutcome(extBase, robot, toolRefusal);
    const refuse = (refusal: string): IkSolveOutcome => ({ ...extBase, reachable: false, refusal, refusalCode: null });
    const frame = computeExternalAxisFrame(link);
    if (!frame) return refuse('The rail frame cannot be computed: the robot is not carried by the rail drive.');
    const solve = externalAxisHooks()?.solve;
    const unavailable = 'No external-axis solver is loaded; the stored AxisPos and ExternalAxisPos are replayed.';
    if (!solve || !externalSolveAvailable()) return refuse(unavailable);
    const limits = externalAxisLimits(link);
    if (external.mode === 'Auto' && !limits) return refuse('Auto needs rail limits');
    poseInF0(frame, targetMatrixWorld, _p3, _q4);
    _cobotOpts.warmStart = undefined;
    _cobotOpts.opw = robot.getOpwParams() ?? undefined;
    const result = solve(robot, _p3, _q4, {
      ...external, previousMm: external.previousMm ?? external.valueMm ?? link.drive.currentPosition,
      ...(limits ?? { lowerMm: -1e6, upperMm: 1e6 }),
      reference: seed ?? currentDriveAngles(robot), weights: externalAxisWeights(robot),
      direction: frame.direction, unitsPerMm: frame.unitsPerMm, cobotOpts: _cobotOpts,
    });
    if (!result) return refuse(unavailable);
    if (result.refusalCode) return solverRefusalOutcome(extBase, robot, result.refusalCode);
    const reachable = result.status === 'Ok' && result.angles !== null;
    const messages: Record<string, string> = {
      Unreachable: 'the pose is not reachable at the fixed rail value',
      NoSolution: 'the pose is not reachable at any rail value',
      SearchExhausted: 'Auto found no rail value for this target; set the rail value (Fixed)',
      LimitExceeded: 'the requested configuration exceeds the limits',
      BadInput: 'the external-axis solve input is invalid',
      UnsupportedGeometry: 'Auto needs a spherical wrist or UR geometry; set the rail value per target (Fixed)',
    };
    if (reachable && wantIndex !== undefined) {
      // The requested configuration (like the 6-axis solve): out of range is a named refusal, never the closest one.
      if (!(wantIndex >= 0 && wantIndex < result.solutions.length)) {
        return { ...extBase, solver: robot.WristType === 'NonSpherical' ? 'cobot' : 'pieper', externalAxisMm: result.externalAxisMm,
          externalStatus: result.status, generic: result.generic, solutions: result.solutions, reachable: false,
          refusal: `solutionIndex ${wantIndex} is out of range: this pose has ${result.solutions.length} reachable configuration(s) at the rail value ${result.externalAxisMm} mm, indices 0..${result.solutions.length - 1}.`,
          refusalCode: null };
      }
      result.angles = result.solutions[wantIndex];
    }
    const index = result.solutions.findIndex(s => result.angles && s.length === result.angles.length
      && s.every((v, i) => v === result.angles![i]));
    return { ...extBase, solver: robot.WristType === 'NonSpherical' ? 'cobot' : 'pieper',
      externalAxisMm: result.externalAxisMm, externalStatus: result.status, generic: result.generic,
      solutions: result.solutions, selectedIndex: index < 0 ? 0 : index, angles: result.angles,
      reachable, refusal: reachable ? null : `${result.status}: ${messages[result.status] ?? 'no joint configuration was returned'}.`,
      refusalCode: null };
}

/** The Auto search weights of a robot, read from its raw extras (the inspector writes there; defaults as in the schema). */
export function externalAxisWeights(robot: RVRobotIK): ExternalAxisWeights {
  const raw = (robot.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
  const num = (key: string, fallback: number): number => typeof raw?.[key] === 'number' ? raw[key] as number : fallback;
  return { travelPerM: num('ExternalAxisTravelWeight', 1), jointReserve: num('ExternalAxisJointReserveWeight', 2),
    offsetPerM: num('ExternalAxisOffsetWeight', 0.5), preferredOffsetMm: num('ExternalAxisPreferredOffset', 0) };
}

/** Reach state of a waypoint at its stored rail value (the visualizer); null for a robot without an external axis.
 *  plan-2585 B9: a running coupled path checks the drawn pose `display` at the rail value `railMm` it would use there. */
export function reachOfExternalAxis(robot: RVRobotIK, target: RVIKTarget, display?: Matrix4, railMm?: number): 'reachable' | 'unreachable' | 'unknown' | null {
  if (!externalAxisOf(robot)) return null;
  const solved = solveRobotToWorldPose(robot, display ?? target.node.matrixWorld, target.AxisPos, undefined,
    { claim: false, external: { mode: 'Fixed', valueMm: railMm ?? target.ExternalAxisPos } });
  return solved.reachable ? 'reachable' : solved.solver === null ? 'unknown' : 'unreachable';
}
