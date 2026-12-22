// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Rail support of the IK target gesture. Rail solving stays in the common authoring helper. */
import { resolveAxisPositions } from '../engine/rv-axis-angle-utils';
import { persistPointMove } from './robot-point-editor-persistence';
import { getSceneStore } from './scene/scene-store-singleton';
import { getActiveEditTarget } from './rv-edit-target';
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVDrive } from '../engine/rv-drive';
import { solveRobotToWorldPose, type IkSolveOutcome } from '../engine/rv-ik-authoring';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';
import {
  ikSolverRegistry, isSerialChain, solveChainForRobot, solveFrameFor, solvePieperForRobot, targetPoseInBase,
  type CobotSolveOpts,
} from '../engine/rv-ik-solver';
import { ikEditStore } from './ik-edit-store';

import type { ExternalAxisTargetEdit, IKTargetEditCandidate } from '../engine/rv-external-axis-types';
import type { IKSolution } from '../engine/rv-ik-solver';
import type { Matrix4 } from 'three';

/** Same target inputs as the command's railSolveOpts; no dependency on the MCP plugin (plugins 2). */
function railSolveOpts(c: IKTargetEditCandidate, stored: boolean, claim = true, displayRailMm?: number) {
  // plan-2585 R3-3: a display-pose solve of a coupled point uses the rail value the coupled run
  // uses there (Fixed); the authored solve keeps the target's own mode and value.
  if (displayRailMm !== undefined) return { claim, external: { mode: 'Fixed' as const, valueMm: displayRailMm } };
  return { claim, external: { mode: stored ? 'Fixed' as const : c.target.ExternalAxisMode, valueMm: c.target.ExternalAxisPos } };
}

/** A configuration list is inspected at the STORED rail value, including for an Auto target. */
export function solveExternalEdit(c: IKTargetEditCandidate, seed: readonly number[] | null | undefined, stored = false, targetWorld = c.node.matrixWorld, claim = true, displayRailMm?: number): IkSolveOutcome | null {
  if (!externalAxisOf(c.robot) && !c.robot.externalAxisDeclared()) { c.externalSolved = undefined; return null; }
  c.drives = c.robot.getAxisDrives();
  const solved = solveRobotToWorldPose(c.robot, targetWorld, seed ?? c.drives.map(d => d.currentPosition), undefined,
    railSolveOpts(c, stored, claim, displayRailMm));
  c.externalSolved = solved;
  return solved;
}

/** Preview only; the authored rail value is written once, together with AxisPos, on release. */
export function previewExternalEdit(c: IKTargetEditCandidate): void {
  if (robotMotionRefusal(c.robot, editorOwnerOf(c.robot))) return;
  const rail = externalAxisOf(c.robot);
  const solved = c.externalSolved;
  if (!rail || !solved?.reachable || solved.externalAxisMm === undefined) return;
  rail.drive.positionOverwrite = true;
  rail.drive.currentPosition = solved.externalAxisMm;
  rail.drive.applyToNode();
}

/** A hover ghost must restore the rail too, even when it stood away from the saved target. */
export function restoreExternalPreview(c: IKTargetEditCandidate): (() => void) | null {
  const drive = externalAxisOf(c.robot)?.drive;
  if (!drive) return null;
  const mm = drive.currentPosition, overwrite = drive.positionOverwrite;
  return () => {
    if (robotMotionRefusal(c.robot, editorOwnerOf(c.robot))) return;
    drive.currentPosition = mm; drive.positionOverwrite = overwrite; drive.applyToNode();
  };
}

/** Claim the rail as well as the joints for a gesture (the mechanical coupling, signals 4). */
export function externalEditDrives(robot: RVRobotIK, drives: RVDrive[]): RVDrive[] {
  const rail = externalAxisOf(robot);
  return rail ? [...drives, rail.drive] : drives;
}

/** Persist the target's CURRENT local transform AND its AxisPos as one
 *  undoable transaction — both halves always, the AxisPos empty when the pose
 *  has no solution. A session without a document keeps its live rail preview. */
export function persistMovedPose(
  c: IKTargetEditCandidate,
  nodePath: string | null | undefined,
  prevPos: [number, number, number],
  prevQuat: [number, number, number, number],
  angles: readonly number[] | null,
  allow: () => boolean = () => true,
  viewer?: RVViewer,
): false | Promise<boolean> {
  if (!externalAxisOf(c.robot)) return false;
  if (!allow()) return Promise.resolve(false);
  const normalized = angles ? resolveAxisPositions(angles, c.drives, [], angles) : null;
  if (angles && !normalized) return Promise.resolve(false);
  const liveOnly = !getSceneStore() && !getActiveEditTarget().assetDocument;
  const railMm = (angles || liveOnly) && c.externalSolved?.reachable ? c.externalSolved.externalAxisMm : undefined;
  const nextRail = railMm ?? c.target.ExternalAxisPos;
  c.target.ExternalAxisPos = nextRail;
  // The common port chooses scene, asset or live-only persistence. An asset
  // editor has no SceneStore, but still owns a document and one history step.
  return persistPointMove(c, nodePath, prevPos, prevQuat, normalized, nextRail, allow, viewer);
}


/** A declared but unavailable rail refuses the edit, rather than authoring a six-axis pose. */
function refuseExternalEdit(c: IKTargetEditCandidate): boolean {
  if (externalAxisOf(c.robot) || !c.robot.externalAxisDeclared()) return false;
  const solved = solveExternalEdit(c, c.target.AxisPos, false, c.node.matrixWorld, false)!;
  const message = solved.refusal!;
  void import('./info-overlay-store').then(({ showInfoOverlay }) => {
    showInfoOverlay(message, { showSpinner: false, autoHideMs: 6000 });
  });
  ikEditStore.updateValues({ reachable: false });
  return true;
}

/** F15: preserve 40bc788de^'s raw-slot selection for insertion without a declared rail.
 * The authoring helper deduplicates before limits, so 10.02 degrees can displace
 * the admissible 10.00-degree slot. selectClosest checks limits on every raw slot. */
export function rawInsertSolutions(c: IKTargetEditCandidate, targetWorld: Matrix4, seed: number[]) {
  const p3: [number, number, number] = [0, 0, 0];
  const q4: [number, number, number, number] = [0, 0, 0, 1];
  targetPoseInBase(c.robot.node.matrixWorld, targetWorld, p3, q4,
    solveFrameFor(c.robot.WristType, c.robot.getJointChain()));
  const chain = c.robot.getJointChain();
  const opts: CobotSolveOpts = { warmStart: new Float64Array(seed) };
  let solutions: IKSolution[] | null;
  // Same routing and warm start as the parent commit's solveFor; no deduplication.
  if (isSerialChain(chain)) {
    opts.opw = undefined;
    solutions = solveChainForRobot(c.robot, p3, q4, opts);
  } else if (c.robot.WristType === 'NonSpherical' && ikSolverRegistry.canSolveCobot && chain) {
    opts.opw = c.robot.getOpwParams() ?? undefined;
    solutions = ikSolverRegistry.solveCobot(chain, p3, q4, opts);
  } else {
    solutions = solvePieperForRobot(c.robot, p3, q4);
  }
  return solutions;
}

function insertWithoutExternalAxis(c: IKTargetEditCandidate, targetWorld: Matrix4, seed: number[]): ReturnType<ExternalAxisTargetEdit['insert']> {
  const solutions = rawInsertSolutions(c, targetWorld, seed);
  const best = solutions ? ikSolverRegistry.selectClosest(solutions, seed, c.drives) : null;
  if (best) {
    const angles = resolveAxisPositions(best, c.drives);
    return angles ? { AxisPos: angles } : null;
  }
  return solutions?.some(s => s.reachable) ? null : { AxisPos: [] };
}

/** The gesture adapter is installed only after the browser has activated the rail feature.
 * Insertion and refusal may also load this adapter directly, without activating that feature. */
export const targetEdit: ExternalAxisTargetEdit = {
  refuse: refuseExternalEdit,
  insert(c, targetWorld, decision) {
    if (refuseExternalEdit(c)) return null;
    if (decision) {
      if (!decision.reachable && (decision.limitRejected || decision.externalStatus === 'LimitExceeded')) return null;
      return { AxisPos: decision.angles ?? [], ...(decision.externalAxisMm !== undefined
        ? { ExternalAxisPos: decision.externalAxisMm, ExternalAxisMode: decision.externalAxisMode } : {}) };
    }
    // Pre-solve AxisPos (so AxisPos-replay works in builds without the solver).
    // Gated by the same per-robot free-tier claim as live re-solving (§11-A3): a
    // robot beyond the free limit just stores an empty AxisPos (replay still works).
    // claimLiveSolve already returns false when tier === 'none' (== !available),
    // so the extra `available &&` guard is redundant.
    if (!ikSolverRegistry.claimLiveSolve(c.robot.node.uuid)) return { AxisPos: [] };
    c.drives = c.robot.getAxisDrives();
    const seed = c.drives.map(d => d.currentPosition);
    // Rail wrist-type routing (Cobot vs Pieper) stays in the common authoring helper.
    const solved = solveExternalEdit(c, seed, false, targetWorld);
    if (!solved) return insertWithoutExternalAxis(c, targetWorld, seed);
    // Joint limits gate the selection (plan-772 Phase 5): an interpolated
    // waypoint must not be born carrying a configuration the rig cannot hold.
    const angles = solved.angles ? resolveAxisPositions(solved.angles, c.drives) : null;
    if ((solved.reachable && !angles) || (!solved.reachable && solved.limitRejected > 0)) return null;
    return solved.reachable && solved.externalAxisMm !== undefined
      ? { AxisPos: angles ?? [], ExternalAxisPos: solved.externalAxisMm } : { AxisPos: angles ?? [] };
  },
  solve(c: IKTargetEditCandidate, seed: readonly number[] | null, targetWorld?: Matrix4, claim = true, displayRailMm?: number): IKSolution[] | null | undefined {
    if (!externalAxisOf(c.robot) && !c.robot.externalAxisDeclared()) { c.externalSolved = undefined; return undefined; }
    const previous = c.externalSolved;
    const solved = solveExternalEdit(c, seed ?? c.target.AxisPos, seed === null, targetWorld, claim, displayRailMm)!;
    // The cold configuration query must not replace the Auto solve used for preview and commit.
    if (seed === null && previous) c.externalSolved = previous;
    return solved.solver === null ? null : solved.reachable
      ? solved.solutions.map(angles => ({ angles, reachable: true })) : [];
  },
  preview: previewExternalEdit, restore: restoreExternalPreview,
  drives: externalEditDrives, persist: persistMovedPose,
};
