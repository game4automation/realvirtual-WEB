// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The IKTarget transform-commit participant (plan-2516 Phase 1, §2.2).
 *
 * A path point stores the joint angles of its pose (`AxisPos`, plus the rail
 * value `ExternalAxisPos` on a robot with an external axis). Every NEW move of
 * a point — point editor, `editor.transform`, numeric pose, the asset editor's
 * gizmo, MCP — reaches `RvDocument.applyOp`, which asks this participant once.
 * It solves the pose the node WILL have and answers with the field writes that
 * go into the same history step. Undo, redo and document replay play those values
 * back. Recorded point poses replay their validated field writes.
 *
 * Decisions (plan-2516):
 *  - Unreachable pose → `AxisPos []` ("not taught") in the same step, never the
 *    angles of the previous pose (R1 of plan-2404).
 *  - Joint limits or an unavailable rail refuse the move — nothing applies.
 *  - Prefer the stored angles, otherwise use the path occurrence.
 *  - The caller already wrote `AxisPos` in the same step (MCP, numeric pose,
 *    point editor) → nothing is added (no double solve).
 *  - No or more than one robot reaches the point → no guess: `AxisPos []` and a
 *    Problems entry naming the point.
 *  - A point carries no scale: a move that changes it is refused.
 *  - plan-2592 K11: a move the placement transform builder marked as a rigid
 *    co-move with every robot addressing the point adds nothing.
 */

import { rememberPointConfiguration } from '../engine/rv-ik-arm-configuration';
import type { Matrix4, Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKTarget } from '../engine/rv-ik-target';
import type { RvPrimitiveOp, RvSetFieldOp } from '../ops/rv-unified-ops';
import { freshOpId } from '../ops/rv-op-utils';
import { robotsForIKSelection } from '../engine/rv-ik-path';
import { shouldRetargetIKPoint } from '../engine/rv-ik-point-binding';
import type { IkSolveOutcome } from '../engine/rv-ik-authoring';
import { editReference, pointReference, solvePoint } from './robot-point-policy';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { resolveAxisPositions } from '../engine/rv-axis-angle-utils';
import {
  TransformCommitRefusal, type TransformCommitContext, type TransformCommitParticipant,
} from '../engine/rv-transform-commit-types';
import { isPlacementCarried } from '../engine/rv-placement-carried';
import { localPoseOf } from '../ops/rv-transform-commit-apply';
import { clearProblem, reportProblem } from './problems-store';

/** Rail inputs of one solve. */
export interface PointRailInput { mode: 'Fixed' | 'Auto'; valueMm: number; previousMm: number }

/** The solver seam (tests count it); default: the shared authoring solve, without a live-solve claim. */
export type PointMoveSolve = (robot: RVRobotIK, targetWorld: Matrix4, seed: readonly number[], external: PointRailInput) => IkSolveOutcome;

const SCALE_EPS = 1e-9;

/** Problems id of a point whose move found no single robot. */
export function pointRobotProblemId(path: string): string { return `ik-target-move-robot:${path}`; }

/** UI and MCP describe the same stored, untaught state. */
export function sharedPointMoveHint(node: Object3D, path: string, robots: number): string {
  return `"${node.name || path}" was moved without solving its joint angles, because ${robots} robots address it. It is "not taught" until one robot addresses it and it is moved or taught again.`;
}

/** Shared by the pre-solved editor port and generic transform commits. No robot may teach for the others. */
export function sharedPointMove(registry: NodeRegistry | null | undefined, node: Object3D, path: string): boolean {
  const robots = registry ? robotsForIKSelection(registry, node) : [];
  if (robots.length <= 1) return false;
  reportProblem({
    id: pointRobotProblemId(path), code: 'ik-target-move-robot', severity: 'warning',
    title: 'Moved path point belongs to several robots',
    detail: sharedPointMoveHint(node, path, robots.length),
    nodePath: path, componentType: 'IKTarget',
  });
  return true;
}

function sameScale(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= SCALE_EPS);
}

function cloneValue<T>(v: T): T {
  return v === undefined || v === null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v)) as T;
}

function field(path: string, fieldName: string, value: unknown, prev: unknown): RvSetFieldOp {
  return { id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setField', nodePath: path,
    componentType: 'IKTarget', fieldName, value, prev: cloneValue(prev) };
}

/** Build the participant over the live registry (read when a move is committed). */
export function ikTargetTransformParticipant(
  registryOf: () => NodeRegistry | null | undefined,
  solve?: PointMoveSolve,
): TransformCommitParticipant {
  return {
    expand(ctx: TransformCommitContext): RvPrimitiveOp[] {
      const { node, path, op, composite } = ctx;
      const raw = (node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKTarget'];
      if (!raw) return [];
      // plan-2592 K11: a RIGID CO-MOVE with its placement (the point and EVERY robot whose
      // path addresses it moved by the same delta). The stored AxisPos/ExternalAxisPos stay
      // valid and are kept byte-identical — no re-solve, least of all against the old base.
      // A world-fixed compensation (K10) is not marked and takes the rules below.
      if (isPlacementCarried(op)) return [];
      rememberPointConfiguration(node, undefined, [], [], []);
      if (op.transform.scale && !sameScale(op.transform.scale, op.prev.scale ?? localPoseOf(node).scale)) {
        throw new TransformCommitRefusal('A path point has no scale - move or rotate it instead.');
      }
      const registry = registryOf();
      // A common frame move/path conflict is exempt unless the caller actually
      // tries to teach new angles in this composite.
      const hasAxisWrite = composite.some(c => c.kind === 'setField' && c.nodePath === path
        && c.componentType === 'IKTarget' && c.fieldName === 'AxisPos');
      if (!hasAxisWrite && registry && !shouldRetargetIKPoint(registry, ctx)) return [];
      // S4: even a caller's already-solved composite cannot teach a shared point.
      // Append the correction in the SAME transaction, leaving the input immutable.
      if (sharedPointMove(registry, node, path)) return [field(path, 'AxisPos', [], raw['AxisPos'])];
      // The caller solved already (MCP, numeric pose, point editor): its values are the step.
      if (hasAxisWrite) return [];
      const robots = registry ? robotsForIKSelection(registry, node) : [];
      const prevAxis = raw['AxisPos'];
      if (robots.length !== 1) {
        reportProblem({
          id: pointRobotProblemId(path), code: 'ik-target-move-robot', severity: 'warning',
          title: robots.length === 0 ? 'Moved path point has no robot' : 'Moved path point belongs to several robots',
          detail: `"${node.name || path}" was moved without solving its joint angles, because ${robots.length === 0
            ? 'no robot path addresses it' : `${robots.length} robots address it`}. It is "not taught" until one robot addresses it and it is moved or taught again.`,
          nodePath: path, componentType: 'IKTarget',
        });
        return [field(path, 'AxisPos', [], prevAxis)];
      }
      clearProblem(pointRobotProblemId(path));
      const robot = robots[0];
      const live = registry!.componentOn<RVIKTarget>(node, 'IKTarget');
      const drives = robot.getAxisDrives();
      const pathOfPoint = registry!.getAll<import('../engine/rv-ik-path').RVIKPath>('IKPath')
        .map(row => row.instance).find(p => p.robot === robot && live && p.targets.includes(live));
      // The component may still show the last preview. Use the same stored value as undo.
      const stored = Array.isArray(prevAxis) ? prevAxis : [];
      const ref = live ? editReference(robot, live, pathOfPoint, stored) : pointReference(robot, undefined, stored);
      const rail = externalAxisOf(robot);
      const railMm = Number(raw['ExternalAxisPos'] ?? live?.ExternalAxisPos ?? 0);
      const mode = raw['ExternalAxisMode'] === 'Auto' ? 'Auto' as const : 'Fixed' as const;
      const external = { mode, valueMm: railMm, previousMm: railMm };
      const solved = solve ? solve(robot, ctx.targetWorld, ref.seed, external)
        : solvePoint(robot, ctx.targetWorld, ref, undefined, { claim: false, external });
      if (!rail && robot.externalAxisDeclared()) {
        throw new TransformCommitRefusal(solved.refusal ?? 'The robot rail is not available - the point was not moved.');
      }
      let angles: number[] = [];
      if (solved.reachable && solved.angles) {
        const normalized = resolveAxisPositions(solved.angles, drives, [], solve ? ref.seed : solved.angles);
        if (!normalized) throw new TransformCommitRefusal('The pose is unreachable within the joint limits - the point was not moved.');
        angles = normalized;
      } else if (solved.limitRejected > 0) {
        throw new TransformCommitRefusal(solved.refusal ?? 'The pose is unreachable within the joint limits - the point was not moved.');
      }
      const ops: RvPrimitiveOp[] = [field(path, 'AxisPos', angles, prevAxis)];
      if (rail) {
        const nextRail = angles.length > 0 && solved.externalAxisMm !== undefined ? solved.externalAxisMm : railMm;
        ops.push(field(path, 'ExternalAxisPos', nextRail, raw['ExternalAxisPos']));
      }
      rememberPointConfiguration(node, angles.length ? solved.configuration : undefined, angles, op.transform.position, op.transform.quaternion);
      return ops;
    },
  };
}
