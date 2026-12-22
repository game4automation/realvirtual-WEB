// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { pointSolutionAuthority, type PointSolutionInput } from './robot-point-refusal';
import { editReference, solvePoint, linRefusal, configurationArgument, type PointOutcome } from './robot-point-policy';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { IKTargetEditCandidate } from '../engine/rv-external-axis-types';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { ikSolverRegistry } from '../engine/rv-ik-solver';
import { editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';
import { closestSolutionIndex } from '../engine/rv-ik-solution-utils';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKTarget } from '../engine/rv-ik-target';
import type { RobotPointConfigurations } from '../engine/rv-robot-tools-types';
import { armConfigurationLabels, axisLimitProximity, classifyArmConfiguration } from '../engine/rv-ik-arm-flags';

export function pointSolveContext(robot: RVRobotIK, target: RVIKTarget, path?: RVIKPath) {
  const busy = !!robotMotionRefusal(robot, editorOwnerOf(robot));
  const reference = editReference(robot, target, path);
  // `claim` is the free-tier licence slot of the live solver, never axis ownership: authoring a busy
  // robot's point still reserves it (plan-2552 'licence slot, never motion ownership'); axes stay unclaimed.
  return { busy, reference, seed: reference.seed, claim: true, preserveTurns: busy };
}

type Cached = { robot: RVRobotIK; chain: unknown; key: string; solved: PointOutcome; solutions: number[][]; refusal: string | null };
const cache = new WeakMap<RVIKTarget, Map<string, Cached>>();

/** Cache only inspection. Execution still solves and checks its own outcome before any write.
 * Frozen macro replay is validated against its frozen payload by the command, never against live rail state. */
export function inspectPointSolutions(robot: RVRobotIK, target: RVIKTarget, index?: number, input?: PointSolutionInput): Cached {
  target.node.updateWorldMatrix(true, false);
  robot.node.updateWorldMatrix(true, false);
  const drives = robot.getAxisDrives(), rail = externalAxisOf(robot);
  const context = pointSolveContext(robot, target, input?.path);
  const seed = input?.seed ?? context.seed;
  const options = { preserveTurns: context.preserveTurns, ...(input?.options ?? (rail ? { external: { mode: index === undefined && !input?.enumerate ? target.ExternalAxisMode : 'Fixed' as const, valueMm: target.ExternalAxisPos } } : {})) };
  const chain = robot.getJointChain();
  const key = JSON.stringify([index, input?.enumerate, input?.configuration, context.reference.kind,
    context.reference.kind === 'preferred' && drives.map(d => d.currentPosition), ikSolverRegistry.registrationRevision, ikSolverRegistry.canSolveExternal, ikSolverRegistry.wouldGrantLiveSolve(robot.node.uuid),
    target.node.matrixWorld.elements, robot.node.matrixWorld.elements, robot.kinematicsRevision,
    robot.WristType, seed, options, rail?.drive.node.matrixWorld.elements,
    rail && [rail.drive.UseLimits, rail.drive.LowerLimit, rail.drive.UpperLimit],
    drives.map(d => [d.Direction, d.UseLimits, d.LowerLimit, d.UpperLimit])]);
  let entries = cache.get(target);
  if (!entries) { entries = new Map(); cache.set(target, entries); }
  let entry = entries.get(key);
  if (!entry || entry.robot !== robot || entry.chain !== chain || entry.key !== key) {
    // Preserve auto selection's warm start and explicit indices' deterministic enumeration, exactly as execution does.
    const result = solvePoint(robot, target.node.matrixWorld, { ...context.reference, seed: [...seed] }, index,
      { ...options, claim: false }, input?.configuration, input?.enumerate);
    entry = { robot, chain, key, solved: result, solutions: result.solutions, refusal: result.reachable ? null : result.refusal ?? 'No valid solution' };
    // A render inspects the displayed list and both neighbour indices. Retain
    // those variants together, while bounding stale poses and option payloads.
    if (entries.size >= 8) entries.delete(entries.keys().next().value!);
    entries.set(key, entry);
  }
  return entry;
}
export function pointSolutionRefusal(robot: RVRobotIK, target: RVIKTarget, index?: number, input?: PointSolutionInput): string | null {
  const invalid = configurationArgument(input?.configuration, index);
  if (invalid) return invalid;
  const entry = inspectPointSolutions(robot, target, index, input);
  return entry.refusal ?? (input?.path ? linRefusal(robot, target, input.path, input.configuration, input.registry) : null);
}
/** The feature supplies the eager gizmo's synchronous commit hook. */
export function solvePointGesture(c: IKTargetEditCandidate, claim: boolean) {
  c.node.updateWorldMatrix(true, false);
  const external = externalAxisOf(c.robot) ? { mode: c.target.ExternalAxisMode, valueMm: c.target.ExternalAxisPos } : undefined;
  const solved = solvePoint(c.robot, c.node.matrixWorld, editReference(c.robot, c.target, c.ikPath), undefined, { external, claim });
  c.externalSolved = external ? solved : undefined;
  return solved;
}

/** Enumerate the same cold, fixed-rail list that explicit indices address. */
export function pointConfigurations(robot: RVRobotIK, target: RVIKTarget, path?: RVIKPath): RobotPointConfigurations {
  const entry = inspectPointSolutions(robot, target, undefined, { path, enumerate: true }), drives = robot.getAxisDrives();
  const chain = robot.getJointChain(), rail = externalAxisOf(robot), railMm = entry.solved.externalAxisMm;
  const details = entry.solutions.map(angles => ({
    labels: chain ? armConfigurationLabels(classifyArmConfiguration(chain, angles)) : undefined,
    nearLimit: axisLimitProximity(rail && railMm !== undefined ? [...drives, rail.drive] : drives,
      rail && railMm !== undefined ? [...angles, railMm] : angles),
    ...(railMm !== undefined ? { railMm } : {}),
  }));
  return { solutions: entry.solutions, selectedIndex: entry.solved.selectedIndex,
    closestIndex: closestSolutionIndex(entry.solutions, drives.map(d => d.currentPosition), drives), details,
    rejected: entry.solved.limitRejected, rejectedAxes: entry.solved.limitRejectedAxes };
}
pointSolutionAuthority.refusal = pointSolutionRefusal;
