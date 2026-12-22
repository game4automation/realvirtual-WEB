// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Matrix4, Object3D } from 'three';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RVIKTarget } from '../engine/rv-ik-target';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { AxisAngleDrive } from '../engine/rv-axis-angle-utils';
import { type JointChainParams, ikSolverRegistry, isSerialChain, targetPoseInBase } from '../engine/rv-ik-solver';
import { solveRobotToWorldPose, type IkSolveOutcome } from '../engine/rv-ik-authoring';
import { reachableSolutions, solutionsWithinLimits } from '../engine/rv-ik-solution-utils';
import { choosePointSolution, exactPose, needsColdStart, pointAngles, preferredHome, preferredReference,
  type PointDecision, type PointReference } from '../engine/rv-ik-config-policy';
import { configurationOfAngles, isArmConfiguration, type ArmConfiguration } from '../engine/rv-ik-configured-solution';
import { resolveIKPathTarget } from '../engine/rv-ik-path-target';
import { chainFk, orientationErrorDeg, positionErrorMm, type Vec3, type Quat } from '../engine/rv-robot-fk';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { computeExternalAxisFrame, poseInF0, poseInBaseAt } from '../engine/rv-external-axis-frame';
import { fieldOverrideTargetOf } from '../ops/rv-reference-guard';
import { isReleased } from '../rv-release-gate';

export type PointOutcome = IkSolveOutcome & { decision?: PointDecision };

export function homeDefault(node: Object3D, root: Object3D | null | undefined, drives: readonly AxisAngleDrive[],
  chain: JointChainParams | null, recorded?: number[] | null): { homeJoints?: number[]; homeNotPrefilled?: string } {
  const prior = node.userData.realvirtual?.RobotIK?.HomeJoints;
  if (prior?.length) return {};
  if (fieldOverrideTargetOf(node, 'RobotIK', root ?? null)) return { homeNotPrefilled: 'placed-content' };
  const home = preferredHome(drives, chain);
  if (!home || recorded === null) return { homeNotPrefilled: 'preferred-home-not-front-up' };
  if (recorded !== undefined && (!exactPose(recorded, drives) || recorded.some((v, i) => v !== home[i]))) {
    throw new Error('Recorded HomeJoints no longer match the rig');
  }
  return { homeJoints: recorded ?? home };
}

export function pointReference(robot: RVRobotIK, previous?: RVIKTarget | null, ownAxisPos?: readonly number[]): PointReference {
  const drives = robot.getAxisDrives(), home = robot.node?.userData.realvirtual?.RobotIK?.HomeJoints;
  if (exactPose(ownAxisPos, drives)) return { kind: 'own', seed: [...ownAxisPos] };
  if (previous?.hasReplayAngles(drives.length)) return { kind: 'previous', seed: [...previous.AxisPos] };
  if (Array.isArray(home) && home.length === drives.length && home.every(Number.isFinite)) return { kind: 'home', seed: [...home] };
  return preferredReference(drives);
}

export function editReference(robot: RVRobotIK, target: RVIKTarget, path?: RVIKPath, ownAxisPos = target.AxisPos) {
  const selected = path ?? robot.getPaths?.().find(p => p.targets.includes(target));
  return pointReference(robot, selected?.targets[selected.targets.indexOf(target) - 1], ownAxisPos);
}

/** Add addresses the raw Path array, which may contain unresolved entries. */
export function beforeInsertion(registry: NodeRegistry, path: RVIKPath, index: number) {
  const refs = path.node.userData.realvirtual?.IKPath?.Path;
  for (let i = index - 1; i >= 0; i--) {
    const target = resolveIKPathTarget(registry, path.node, refs?.[i]);
    if (target) return target;
  }
  return undefined;
}

export function pointOccurrence(registry: NodeRegistry, robot: RVRobotIK, path: RVIKPath, target: RVIKTarget) {
  const index = path.targets.indexOf(target), chain = robot.getJointChain();
  const required = (p: RVIKPath, i: number) => {
    const ref = pointReference(robot, p.targets[i - 1]);
    return ref.kind === 'preferred' ? null : configurationOfAngles(chain, ref.seed).configuration;
  };
  const selected = required(path, index);
  const paths = registry.getAll<RVIKPath>('IKPath').map(row => row.instance).filter(p => p.robot === robot);
  const conflicts = paths.flatMap(p => p.targets.flatMap((t, i) => {
    if (t !== target || p === path && i === index) return [];
    const configuration = required(p, i);
    return configuration && selected && configuration !== selected
      ? [{ pathPath: registry.getAddressForNode(p.node), index: i, configuration }] : [];
  }));
  const pathPath = registry.getAddressForNode(path.node);
  if (!pathPath) throw new Error('The path has no stored address');
  return { pathPath, index, ...(conflicts.length ? { conflicts } : {}) };
}

export function configurationArgument(configuration: unknown, index?: number) {
  if (configuration === undefined) return null;
  if (!isReleased('robot.pathQuality')) return 'unavailable';
  if (index !== undefined) return 'configuration-and-index';
  return isArmConfiguration(configuration) ? null : 'configuration-no-solution';
}

export function linRefusal(robot: RVRobotIK, target: RVIKTarget, path: RVIKPath, requested?: ArmConfiguration,
  registry?: NodeRegistry) {
  if (!requested || requested === 'Auto') return null;
  const i = path.targets.indexOf(target), prev = path.targets[i - 1], next = path.targets[i + 1];
  const cls = (t: RVIKTarget) => configurationOfAngles(robot.getJointChain(), t.AxisPos).configuration;
  const before = prev && cls(prev), own = cls(target);
  const blocked = target.InterpolationToTarget === 'Linear' && before && requested !== before ? target
    : next?.InterpolationToTarget === 'Linear' && own && requested !== own && cls(next) === own ? next : null;
  if (!blocked) return null;
  const args = { targetPath: registry?.getAddressForNode(blocked.node), pathPath: registry?.getAddressForNode(path.node),
    fieldsJson: JSON.stringify({ InterpolationToTarget: 'PointToPoint' }) };
  return 'configuration-change-on-lin: Insert a PTP intermediate point or set the destination to PTP: ik.target.set ' + JSON.stringify(args);
}

function basePose(robot: RVRobotIK, world: Matrix4, mm?: number) {
  const rail = externalAxisOf(robot), pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
  robot.node.updateWorldMatrix(true, false);
  if (rail) {
    const d = rail.drive, frame = computeExternalAxisFrame(rail);
    if (!frame || mm === undefined || !Number.isFinite(mm) || d.UseLimits && (mm < d.LowerLimit || mm > d.UpperLimit)) return null;
    poseInF0(frame, world, pos, quat);
    poseInBaseAt(frame, mm, pos, pos);
  } else {
    if (robot.externalAxisDeclared() || mm !== undefined) return null;
    targetPoseInBase(robot.node.matrixWorld, world, pos, quat, 'chain');
  }
  return { pos, quat };
}

export function closesPoint(robot: RVRobotIK, world: Matrix4, q: unknown, mm?: number): q is number[] {
  const pose = basePose(robot, world, mm), drives = robot.getAxisDrives();
  const chain = drives.length === 6 && robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
  if (!pose || !chain || !exactPose(q, drives)) return false;
  const tcp = chainFk(chain, q).tcp;
  return positionErrorMm(tcp.pos, pose.pos, isSerialChain(chain) ? robot.node.matrixWorld.elements : undefined) <= .1
    && orientationErrorDeg(tcp.quat, pose.quat) <= .05;
}

/** Frozen rows never use solver selection, even when the live robot is on a different turn. */
export function replayPoint(robot: RVRobotIK, world: Matrix4, q: unknown, mm?: number): PointOutcome {
  const valid = closesPoint(robot, world, q, mm), angles = valid ? [...q] : null;
  return { reachable: valid, angles, solutions: angles ? [angles] : [], selectedIndex: valid ? 0 : -1,
    solver: null, solveFrame: 'chain', tier: ikSolverRegistry.tier, limitRejected: 0, limitRejectedAxes: [],
    refusal: valid ? null : 'The frozen angles do not close against the target pose within the drive limits.',
    refusalCode: valid ? null : 'frozen-angles-mismatch', externalAxisMm: mm };
}

export function frozenConfigurationRefusal(robot: RVRobotIK, requested: ArmConfiguration | undefined, angles: number[]) {
  if (!requested || requested === 'Auto') return null;
  if (!exactPose(angles, robot.getAxisDrives())) return 'frozen-angles-mismatch';
  const actual = configurationOfAngles(robot.getJointChain(), angles);
  return actual.configuration === requested ? null : actual.refusal ?? 'configuration-no-solution';
}

export function recordedPointArgs(stored: Record<string, unknown>, value: Record<string, unknown>) {
  delete stored.conflicts;
  if (!Array.isArray(value.angles)) return stored;
  const rail = stored.railFrozen as Record<string, unknown> | undefined;
  return { ...stored, frozenAngles: value.angles,
    ...(rail ? { railFrozen: { ...rail, angles: value.angles, mm: value.externalAxisMm } } : {}) };
}

/** F15: a rejected 10.02° raw slot must not hide a legal 10.00° slot on insert. */
export function recoverInsert(robot: RVRobotIK, ref: PointReference, raw: readonly import('../engine/rv-ik-solver').IKSolution[]) {
  const rows = raw.filter(s => s.reachable).map(s => s.angles);
  return choosePointSolution(rows, robot.getAxisDrives(), robot.getJointChain(), ref).choice;
}

/** The existing authoring route owns solver eligibility, frame, licence, rail and diagnostics. */
export function solvePoint(robot: RVRobotIK, world: Matrix4, ref: PointReference, index?: number,
  options?: Parameters<typeof solveRobotToWorldPose>[4], configuration: ArmConfiguration = 'Auto', enumerate = false): PointOutcome {
  const drives = robot.getAxisDrives(), chain = robot.getJointChain();
  let result = solveRobotToWorldPose(robot, world, ref.seed, enumerate ? 0 : index, options);
  const choose = () => choosePointSolution(result.solutions, drives, chain, ref, configuration, index);
  let decision = choose();
  if (!enumerate && result.solver === 'cobot' && index === undefined && result.solutions.length <= 1
    && (needsColdStart(decision.choice) || configuration !== 'Auto' || ref.kind === 'preferred')) {
    // An indexed request suppresses warmStart. For a rail, solve at the selected
    // carriage position in Basis(e), never run Auto again to find another rail.
    let cold: number[][] = [];
    if (!externalAxisOf(robot)) {
      const retry = solveRobotToWorldPose(robot, world, ref.seed, 0, options);
      cold = retry.solutions;
      // Keep a warm limit refusal if the cold pass found no geometric candidate.
      if (!result.reachable && (retry.reachable || retry.limitRejected || !result.limitRejected)) result = retry;
    } else if (chain && (result.reachable || options?.external?.mode === 'Fixed'
      && ['Unreachable', 'LimitExceeded'].includes(result.externalStatus ?? ''))) {
      const pose = basePose(robot, world, result.externalAxisMm);
      if (pose) {
        const raw = ikSolverRegistry.solveCobot(chain, pose.pos, pose.quat, { opw: robot.getOpwParams() ?? undefined });
        cold = solutionsWithinLimits(reachableSolutions(raw ?? [], drives), drives, ref.seed).kept
          .filter(q => closesPoint(robot, world, q, result.externalAxisMm));
      }
    }
    if (cold.length) {
      const solutions = reachableSolutions([...cold, ...result.solutions].map(angles => ({ angles, reachable: true })), drives);
      result = { ...result, reachable: true, solutions, refusal: null, refusalCode: null,
        ...(result.externalStatus ? { externalStatus: 'Ok' } : {}) };
      decision = choose();
    }
  }
  const { choice } = decision;
  if (!choice || !result.reachable) {
    if (configuration !== 'Auto' && decision.refusal) return { ...result, reachable: false, angles: null,
      refusal: decision.refusal, refusalCode: decision.refusal, selectedIndex: -1 };
    return result.reachable ? { ...result, reachable: false, refusalCode: 'joint-limits',
      refusal: 'The complete pose is unreachable within joint limits.', angles: null, configuration: undefined,
      selectedIndex: -1, solutions: [], limitRejected: result.limitRejected + Math.max(1, result.solutions.length) } : result;
  }
  return { ...result, decision: choice, selectedIndex: choice.solutionIndex, angles: choice.angles,
    configuration: result.selectedIndex === choice.solutionIndex ? result.configuration : undefined,
    solutions: result.solutions.map(q => pointAngles(q, drives, ref.seed) ?? q) };
}
