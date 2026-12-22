// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { externalAxisOf } from '../../core/engine/rv-external-axis-link';
import { computeExternalAxisFrame, poseInBaseAt, poseInF0 } from '../../core/engine/rv-external-axis-frame';
import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { chainFk, positionErrorMm, orientationErrorDeg, type Vec3, type Quat } from '../../core/engine/rv-robot-fk';
import { ikSolverRegistry, isSerialChain, solveFrameFor, targetPoseInBase, type JointChainParams, type CobotSolveOpts } from '../../core/engine/rv-ik-solver';
import { currentDriveAngles, type IkSolveOutcome } from '../../core/engine/rv-ik-authoring';
import { solveRobotToWorldPoseProbe, serialProbeRig } from '../../core/engine/rv-ik-probe';
import { isSerialAxisCount } from '../../core/engine/rv-robot-chain';
import { capturePoseRadii, checkPose, readWorldMatrix } from '../../core/engine/rv-collision-pose-check';
import type { RVCollisionManager } from '../../core/engine/rv-collision-manager';
import { sampleSegment, travelBoundMm, type PathSamplingParams, type CheckedPose, type CollisionSegment, type PathCollisionResult } from '../../core/engine/rv-collision-path-sampling';
import { railTargetCheck } from './rv-mcp-robot-external';
import { linAvailable, linStartCheck, linSolveStep, linProfileStep, linMaxJump, LIN_MAX_STEP_JUMP_DEG, type RVIKPath } from '../../core/engine/rv-ik-path';
import { resolveAxisPositions } from '../../core/engine/rv-axis-angle-utils';
import { pathQuality, type PathNote, type PathQualityParams } from '../../core/engine/rv-ik-path-quality';
import { isReleased } from '../../core/rv-release-gate';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import type { RVIKTarget } from '../../core/engine/rv-ik-target';

import { solveRobotReachProbe, singularity, nearJointLimits } from '../../core/engine/rv-ik-reach-diagnostics';
export { singularValues6, singularity } from '../../core/engine/rv-ik-reach-diagnostics';

export type { PathSamplingParams } from '../../core/engine/rv-collision-path-sampling';
export type PathCheckParams = PathSamplingParams & PathQualityParams & { reachabilityOnly?: boolean };
export type ReachProbeMemo = Map<RVIKTarget, IkSolveOutcome>;

/** Replay FK is measured at this target's stored rail value, also when its authoring mode is Auto. */
export function storedTargetPose(robot: RVRobotIK, target: RVIKTarget, p: Vec3, q: Quat): void {
  const rail = externalAxisOf(robot);
  const frame = rail ? computeExternalAxisFrame(rail) : null;
  if (frame) { poseInF0(frame, target.node.matrixWorld, p, q); poseInBaseAt(frame, target.ExternalAxisPos, p, p); }
  else targetPoseInBase(robot.node.matrixWorld, target.node.matrixWorld, p, q, 'chain');
}

/** Stored angles of a waypoint listing, shared with the path checker through storedTargetPose. */
export function storedAnglesReach(robot: RVRobotIK, t: RVIKTarget, chain: JointChainParams | null) {
  if (!chain || !t.hasReplayAngles(robot.getAxisDrives().length)) return null;
  const fk = chainFk(chain, t.AxisPos);
  const ref: Vec3 = [0, 0, 0];
  const refQ: Quat = [0, 0, 0, 1];
  storedTargetPose(robot, t, ref, refQ);
  return {
    positionErrorMm: Math.round(positionErrorMm(fk.tcp.pos, ref, isSerialChain(chain) ? robot.node.matrixWorld.elements : undefined) * 100) / 100,
    orientationErrorDeg: Math.round(orientationErrorDeg(fk.tcp.quat, refQ) * 100) / 100,
  };
}

/** Runs the exact replay profile and solver without applying any result or
 * claiming a live slot. Predecessor angles model the PTP arrival state. */
export function predictLinear(path: RVIKPath, index: number, dt: number, predecessorAngles: readonly number[],
  sample?: (angles: readonly number[]) => void) {
  const started = performance.now();
  const unknown = (reason: string, steps = 0) => ({ mode: "unknown" as const, reason, steps, dt, speedOverride: path.SpeedOverride });
  try {
    const source = path.robot!;
    const robot = isSerialAxisCount(source.getAxisDrives().length) ? serialProbeRig(source, readWorldMatrix(source.node)) : source;
    const target = path.targets[index], previous = path.targets[index - 1];
    // plan-2676 D5: the path runs nominal steps at every simulation speed (a faster simulation
    // runs more of them per frame), so the per-step prediction uses the global factor 1.
    const base = { steps: 0, dt, speedOverride: path.SpeedOverride, globalSpeedOverride: 1 };
    const fallback = (reason: string, steps = 0, atFraction?: number) => ({ ...base, mode: 'ptp-fallback' as const, reason, steps, ...(atFraction === undefined ? {} : { atFraction }) });
    if (!previous || !linAvailable(robot, robot.getAxisDrives().length)) return fallback('unavailable');
    const frame = solveFrameFor(robot.WristType, robot.getJointChain());
    const p: Vec3 = [0, 0, 0], q: Quat = [0, 0, 0, 1];
    targetPoseInBase(readWorldMatrix(source.node), readWorldMatrix(previous.node), p, q, frame);
    const startP = new Vector3(...p), startQ = new Quaternion(...q);
    targetPoseInBase(readWorldMatrix(source.node), readWorldMatrix(target.node), p, q, frame);
    const endP = new Vector3(...p), endQ = new Quaternion(...q);
    let seed = [...predecessorAngles];
    const warm = new Float64Array(robot.getAxisDrives().length), opts: CobotSolveOpts = {};
    const solve = (pos: Vector3, quat: Quaternion) => {
      pos.toArray(p); quat.toArray(q);
      return linSolveStep(robot, p, q, seed, warm, opts);
    };
    const start = solve(startP, startQ);
    if (start) sample?.(start);
    const reason = linStartCheck(true, start, seed, true, robot.getAxisDrives());
    if (reason) return fallback(reason);
    if (!solve(endP, endQ)) return fallback('end-unreachable');
    if (!(dt > 0) || !Number.isFinite(dt) || base.globalSpeedOverride === 0) {
      return unknown('prediction-not-advancing');
    }
    const state = { distance: startP.distanceTo(endP), position: 0, speed: 0, decel: false };
    const pos = new Vector3(), quat = new Quaternion();
    for (let steps = 1; steps <= 20_000; steps++) {
      if (performance.now() - started >= 300) return unknown('prediction-budget', steps - 1);
      const fraction = linProfileStep(state, target.LinearSpeedToTarget, target.LinearAcceleration, dt, path.SpeedOverride, base.globalSpeedOverride, state);
      const angles = solve(pos.lerpVectors(startP, endP, fraction), quat.slerpQuaternions(startQ, endQ, fraction));
      if (angles) sample?.(angles);
      if (!angles || linMaxJump(angles, seed, robot.getAxisDrives()) > LIN_MAX_STEP_JUMP_DEG) return fallback(angles ? 'step-jump' : 'step-unreachable', steps, fraction);
      const resolved = resolveAxisPositions(angles, robot.getAxisDrives(), [], seed);
      if (!resolved) return fallback('step-unreachable', steps, fraction);
      seed = resolved;
      if (fraction >= 1) return { ...base, mode: 'lin' as const, steps, endAngles: seed };
    }
    // A query budget is not a runtime fallback: never claim replay would switch
    // to PTP merely because a diagnostic could not finish within its work bound.
    return unknown('prediction-budget', 20_000);
  } catch {
    // A diagnostic failure in one segment must not hide the remaining targets.
    return unknown('prediction-error');
  }
}

// A completed check can also have ok: false. Only a missing robot has no report.
export type PathCheckResult =
  | (ReturnType<typeof checkResolvedPath> & { error?: never })
  | { ok: false; error: string; targets?: never; issues?: never; notes?: never;
      quality?: never; liveSolve?: never; collision?: never };

export function checkPath(path: RVIKPath, dt: number, collision?: PathCollisionOptions, reachabilityOnly = false,
  memo?: ReachProbeMemo, params: PathQualityParams = collision ?? {}): PathCheckResult {
  const source = path.robot;
  if (!source) return { ok: false, error: 'No robot resolves for this path. Repair it with ik.robot.rigDiagnose before checking.' };
  return checkResolvedPath(path, source, dt, collision, reachabilityOnly, memo, params);
}

function checkResolvedPath(path: RVIKPath, source: RVRobotIK, dt: number, collision: PathCollisionOptions | undefined,
  reachabilityOnly: boolean, memo: ReachProbeMemo | undefined, params: PathQualityParams) {
  const robot = isSerialAxisCount(source.getAxisDrives().length) ? serialProbeRig(source, readWorldMatrix(source.node)) : source;
  const chain = robot.getAxisDrives().length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
  const drives = robot.getAxisDrives();
  const issues: { index: number; code: string; refusal: string }[] = [];
  const notes: PathNote[] = [];
  const quality = !reachabilityOnly && isReleased('robot.pathQuality')
    ? pathQuality(path, robot, chain, params, notes, issues) : null;
  const collisionAngles: (number[] | null)[] = [], arrivalAngles: (number[] | null)[] = [];
  let predecessor = currentDriveAngles(robot);
  const targets = path.targets.map((target, index) => {
    const hasAngles = target.hasReplayAngles(drives.length);
    const solved = memo?.get(target) ?? solveRobotReachProbe(source, readWorldMatrix(target.node),
      hasAngles ? target.AxisPos : predecessor, target.ExternalAxisPos);
    memo?.set(target, solved);
    const noSolver = solved.solver === null;
    if (noSolver) notes.push({ index, reason: solved.refusal! });
    if (!noSolver && !solved.reachable) issues.push({ index, code: solved.refusalCode ?? (solved.limitRejected ? 'joint-limits' : noSolver ? 'solver-unavailable' : 'unreachable'), refusal: solved.refusal! });
    if (!hasAngles) issues.push({ index, code: 'no-angles', refusal: 'This waypoint has no replay angles. Solve it with ik.target.solve before running the path.' });
    const seed = quality?.seed(index) ?? predecessor;
    const stored = hasAngles ? resolveAxisPositions(target.AxisPos, drives, [], seed) : null;
    if (hasAngles && !stored) issues.push({ index, code: 'joint-limits', refusal: 'Stored AxisPos has no representation within joint limits; replay skips this waypoint.' });
    const angles = hasAngles ? stored : solved.angles;
    const fk = chain && stored ? chainFk(chain, stored).tcp : null;
    const p: Vec3 = [0, 0, 0], q: Quat = [0, 0, 0, 1];
    // A rail robot: the stored joints belong to the base at the target's OWN rail value, not to where the rail stands now.
    storedTargetPose(robot, target, p, q);
    const sample = quality?.visit(index, stored, fk);
    const prediction = !reachabilityOnly && index > 0 && target.InterpolationToTarget === 'Linear'
      ? predictLinear(path, index, dt, sample ? seed : predecessor, sample) : null;
    if (prediction && prediction.mode !== 'lin') quality?.unknown(index, prediction.reason);
    if (prediction?.mode === 'ptp-fallback') issues.push({ index, code: 'lin-fallback', refusal: `LIN falls back to PTP (${prediction.reason}). Adjust the waypoint or speed and check again.` });
    if (stored) predecessor = prediction?.mode === 'lin' && 'endAngles' in prediction ? prediction.endAngles as number[] : stored;
    collisionAngles.push(!noSolver && !solved.reachable ? null : angles);
    arrivalAngles.push(collisionAngles[index] && prediction?.mode === 'lin' && 'endAngles' in prediction ? prediction.endAngles as number[] : collisionAngles[index]);
    return { index, name: target.node.name, hasAngles, reachable: noSolver ? null : solved.reachable,
      ...railTargetCheck(robot, target),
      refusal: solved.refusal, code: solved.refusalCode ?? (solved.reachable ? null : solved.limitRejected ? 'joint-limits' : 'unreachable'),
      storedDriftMm: fk ? positionErrorMm(fk.pos, p, isSerialChain(chain) ? robot.node.matrixWorld.elements : undefined) : null, storedDriftDeg: fk ? orientationErrorDeg(fk.quat, q) : null,
      singularity: chain && angles ? singularity(chain, angles) : null,
      nearLimit: angles ? nearJointLimits(drives, chain, angles) : [],
      ...(prediction ? { linSegment: { runtimePrediction: prediction.mode === 'lin'
        ? { mode: prediction.mode, steps: prediction.steps, dt: prediction.dt, speedOverride: prediction.speedOverride, globalSpeedOverride: prediction.globalSpeedOverride }
        : prediction } } : {}) };
  });
  quality?.finish();
  const key = robot.node.uuid;
  return { ok: issues.length === 0, targets, issues, notes,
    ...(quality ? { quality: quality.summary } : {}),
    liveSolve: ikSolverRegistry.hasLiveSolveClaim(key) ? 'claimed' : ikSolverRegistry.wouldGrantLiveSolve(key) ? 'available' : 'budget-exhausted',
    collision: checkPathCollision(path, source, chain, collisionAngles, arrivalAngles, reachabilityOnly ? undefined : collision) };
}

export interface PathCollisionOptions extends PathSamplingParams, PathQualityParams {
  manager: RVCollisionManager;
  otherRobotNodes: readonly Object3D[];
}

function checkPathCollision(
  path: RVIKPath, robot: RVRobotIK, chain: JointChainParams | null,
  angles: readonly (number[] | null)[], arrivals: readonly (number[] | null)[], options?: PathCollisionOptions,
): PathCollisionResult {
  const started = options?.manager ? performance.now() : 0;
  const positive = (value: number | undefined, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  const maxSamples = options?.maxSamples;
  const params = { sampleDeg: positive(options?.sampleDeg, 2), sampleMm: positive(options?.sampleMm, 10),
    maxSamples: typeof maxSamples === 'number' && Number.isInteger(maxSamples) && maxSamples >= 2 ? maxSamples : 200 };
  const result: PathCollisionResult = { checked: true, approximate: true,
    approximateReason: 'PTP ramps and LIN fallback are not reproduced; LIN refinement bounds use the solved coarse poses (approximation)', params,
    samples: 0, samplesCoarse: 0, samplesRefined: 0, hits: [], segments: [],
    minGapMm: null, minGapKind: 'no-obstacles', minGapMovingMm: null, ms: 0 };
  const finish = () => { result.ms = performance.now() - started; return result; };
  if (!options?.manager) { result.checked = false; result.reason = 'No collision manager available'; return result; }
  const drives = robot.getAxisDrives();
  const readiness = checkPose(options.manager, robot.node, drives, null, options.otherRobotNodes);
  if (readiness.status !== 'ok') {
    result.checked = false; result.reason = readiness.hint;
    result.kind = readiness.status === 'notReady' ? 'not-ready' : 'no-role';
    return finish();
  }
  const evaluate = (axes: number[]): CheckedPose => {
    const pose = checkPose(options.manager, robot.node, drives, axes, options.otherRobotNodes);
    // The synchronous query cannot change manager readiness between samples.
    if (pose.status !== 'ok') throw new Error(pose.hint);
    return pose;
  };
  const rotary = drives.map(d => d.isRotary);
  const radii = new WeakMap<number[], number[] | null>();
  const radiiOf = (pose: number[]) => {
    if (!radii.has(pose)) radii.set(pose, capturePoseRadii(options.manager, robot.node, drives, pose, options.otherRobotNodes));
    return radii.get(pose) ?? null;
  };
  const travel = (a: number[], b: number[]) => {
    const radiiA = radiiOf(a), radiiB = radiiOf(b);
    if (radiiA === null || radiiB === null) return Infinity;
    const bound = travelBoundMm(a, b, radiiA, radiiB, rotary);
    // Provider pairs may move on BOTH sides: relative gap can close by twice
    // the largest point travel. The legacy mover/static bound stays unchanged.
    return options.manager.candidateProvider ? 2 * bound : bound;
  };
  const targets = path.targets;
  for (let index = targets.length === 1 ? 0 : 1; index < targets.length; index++) {
    const mode = targets.length === 1 ? 'pose' : targets[index].InterpolationToTarget === 'Linear' ? 'lin' : 'ptp';
    const segment: CollisionSegment = { index, mode, checked: true, samples: 0, minGapMm: null, minGapMovingMm: null };
    result.segments.push(segment);
    const from = index === 0 ? angles[0] : arrivals[index - 1], to = angles[index];
    if (!from || !to) {
      segment.checked = false; segment.reason = 'An endpoint is unreachable or has no resolved angles';
      result.checked = 'partial'; continue;
    }
    let steps = mode === 'pose' ? 0 : Math.max(1, Math.ceil(Math.max(...to.map((v, i) =>
      Math.abs(v - from[i]) / (isSerialChain(chain) && chain.axisKind[i] === 1 ? params.sampleMm : params.sampleDeg)))));
    const startP = new Vector3(), endP = new Vector3(), startQ = new Quaternion(), endQ = new Quaternion();
    if (mode === 'lin') {
      readWorldMatrix(targets[index - 1].node).decompose(startP, startQ, new Vector3());
      readWorldMatrix(targets[index].node).decompose(endP, endQ, new Vector3());
      steps = Math.max(1, Math.ceil(startP.distanceTo(endP) * 1000 / params.sampleMm),
        Math.ceil(startQ.angleTo(endQ) * 180 / Math.PI / params.sampleDeg));
    }
    let refusal: string | null = null;
    const sampled = sampleSegment(steps, (t, neighbour?: number[]) => {
      if (t === 0) return [...from];
      if (t === 1) return [...to];
      if (mode !== 'lin') return from.map((v, i) => v + (to[i] - v) * t);
      const world = new Matrix4().compose(new Vector3().lerpVectors(startP, endP, t),
        new Quaternion().slerpQuaternions(startQ, endQ, t), new Vector3(1, 1, 1));
      const solved = solveRobotToWorldPoseProbe(robot, readWorldMatrix(robot.node), world, neighbour ?? from);
      if (!solved.reachable || !solved.angles) { refusal = solved.refusal; return null; }
      return solved.angles;
    }, evaluate, params.maxSamples, travel);
    segment.samples = sampled.samples;
    if (sampled.capped) segment.capped = true;
    if (sampled.failedIndex !== undefined) {
      segment.checked = false; segment.reason = refusal ?? 'A LIN intermediate pose is unreachable'; result.checked = 'partial';
    }
    result.samples += sampled.samples; result.samplesCoarse += sampled.samplesCoarse; result.samplesRefined += sampled.samplesRefined;
    let hit = false;
    for (const sample of sampled.entries) {
      const pose = sample.result;
      if (!hit && pose.collided && pose.pair) {
        hit = true; result.hits.push({ segment: index, t: sample.t, axes: sample.pose, pair: pose.pair,
          ...(pose.startContact ? { startContact: true as const } : {}) });
      }
      if (pose.minGapMm !== null) {
        if (segment.minGapMm === null || pose.minGapMm < segment.minGapMm) segment.minGapMm = pose.minGapMm;
        if (result.minGapMm === null || pose.minGapMm < result.minGapMm) {
          result.minGapMm = pose.minGapMm; result.minGapKind = pose.minGapKind;
        }
      }
      if (pose.minGapMovingMm !== null) {
        if (segment.minGapMovingMm === null || pose.minGapMovingMm < segment.minGapMovingMm) segment.minGapMovingMm = pose.minGapMovingMm;
        if (result.minGapMovingMm === null || pose.minGapMovingMm < result.minGapMovingMm) {
          result.minGapMovingMm = pose.minGapMovingMm;
          result.closest = { segment: index, t: sample.t, axes: sample.pose, nearest: pose.nearestMoving, basis: 'moving' };
        }
      }
    }
  }
  return finish();
}
