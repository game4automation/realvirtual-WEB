// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-robot-external.ts - the rail (external axis) part of the waypoint tools (plan-2397 Phase 2).
 *
 * The waypoint tools of `rv-mcp-robot-tools.ts` solve through `solveRobotToWorldPose`; on a robot with an
 * `ExternalAxis` the answer also carries the rail value, which is stored next to `AxisPos` in the SAME edit batch
 * (one undo step) and mirrored to the live target. Every helper is inert for a robot without an external axis.
 */

import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKTarget } from '../engine/rv-ik-target';
import { externalAxisOf } from '../engine/rv-external-axis-link';
import { editorOwnerOf, robotMotionRefusal } from '../engine/rv-robot-point-editor';
import type { Matrix4 } from 'three';
import { solvePoint, type PointOutcome } from './robot-point-policy';
import type { PointReference } from '../engine/rv-ik-config-policy';
import { type IkSolveOutcome } from '../engine/rv-ik-authoring';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { externalAxisLimits, externalAxisLinkOf } from '../engine/rv-external-axis-registry';
import { computeExternalAxisFrame, poseInF0, poseInBaseAt } from '../engine/rv-external-axis-frame';
import { ikSolverRegistry } from '../engine/rv-ik-solver';
import { chainFk, positionErrorMm, orientationErrorDeg, type Vec3, type Quat } from '../engine/rv-robot-fk';

/** Additive chain diagnostics include unusable links, without changing the six robot axes. */
export function railChainReport(robot: RVRobotIK, registry: NodeRegistry | null | undefined): Record<string, unknown> {
  const link = externalAxisLinkOf(robot);
  if (!link) return {};
  const frame = link.unusable === 'drive-not-linear' ? null : computeExternalAxisFrame(link);
  return { externalAxis: {
    drive: registry?.getPathForNode(link.drive.node) ?? null,
    driveAddress: registry?.getAddressForNode(link.drive.node) ?? null,
    role: 'RobotBase', direction: frame?.direction ?? null,
    limitsMm: externalAxisLimits(link), unusable: link.unusable,
  } };
}

/** Report the stored replay value, including Auto targets: checking never optimizes their rail again. */
export function railTargetCheck(robot: RVRobotIK, target: RVIKTarget): Record<string, unknown> {
  const link = externalAxisLinkOf(robot);
  if (!link) return {};
  const limits = externalAxisLimits(link);
  const mm = target.ExternalAxisPos;
  return { externalAxisMm: mm, externalAxisMode: target.ExternalAxisMode,
    externalAxisWithinLimits: Number.isFinite(mm) && (!limits || (mm >= limits.lowerMm && mm <= limits.upperMm)) };
}

/** Read the target's stored rail choice for authoring. */
export function externalAxisValueForTarget(target: RVIKTarget): { mode: 'Fixed' | 'Auto'; valueMm: number } {
  return { mode: target.ExternalAxisMode, valueMm: target.ExternalAxisPos };
}

/** Keep the live rail fields beside their raw extras writes. */
function writeLiveExternalAxis(target: RVIKTarget, mode: 'Fixed' | 'Auto', mm: number): void {
  target.ExternalAxisMode = mode;
  target.ExternalAxisPos = mm;
}

type Solved = Pick<IkSolveOutcome, 'externalAxisMm' | 'externalAxisMode'>;

/** The rail choice a call asks for in its `fieldsJson` (a robot with an external axis only; empty otherwise). */
export interface RailRequest { mode?: 'Fixed' | 'Auto'; mm?: number }
export function railRequest(robot: RVRobotIK, fields: Record<string, unknown>): RailRequest {
  if (!externalAxisOf(robot)) return {};
  const mode = fields['ExternalAxisMode'];
  const mm = fields['ExternalAxisPos'];
  return { ...(mode === 'Fixed' || mode === 'Auto' ? { mode } : {}), ...(typeof mm === 'number' && Number.isFinite(mm) ? { mm } : {}) };
}

/**
 * Solve options: the requested rail choice, merged over the one stored on `target` BEFORE the solve, so the joint
 * angles and the rail value are computed for the same value and stored once (a robot with an external axis only).
 */
export function railSolveOpts(robot: RVRobotIK, target: RVIKTarget | null | undefined, requested: RailRequest = {}):
  { external: { mode: 'Fixed' | 'Auto'; valueMm?: number } } | undefined {
  const link = externalAxisOf(robot);
  if (!link) return undefined;
  const stored = target ? externalAxisValueForTarget(target) : null;
  return { external: { mode: requested.mode ?? stored?.mode ?? 'Fixed', valueMm: requested.mm ?? stored?.valueMm } };
}

/**
 * The `fieldsJson` of a recorded `ik.target.add` with the rail choice resolved to values (commands-mcp rule 6): the
 * mode and the rail value the run will start from. Without it a replay after the rail moved would start from
 * `drive.currentPosition` (live state) instead. The Auto solve is a pure function of these frozen inputs, the
 * frozen pose and the stored document state, so the replay stores the same values.
 */
export function freezeRailFields(robot: RVRobotIK, last: RVIKTarget | null | undefined, fieldsJson: string | undefined): string | undefined {
  const link = externalAxisOf(robot);
  if (!link) return fieldsJson;
  let fields: Record<string, unknown> = {};
  if (fieldsJson !== undefined && fieldsJson.trim() !== '') {
    try { const parsed: unknown = JSON.parse(fieldsJson); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fieldsJson; fields = parsed as Record<string, unknown>; }
    catch { return fieldsJson; }
  }
  const requested = railRequest(robot, fields);
  const stored = last ? externalAxisValueForTarget(last) : null;
  return JSON.stringify({ ...fields, ExternalAxisMode: requested.mode ?? stored?.mode ?? 'Fixed',
    ExternalAxisPos: requested.mm ?? stored?.valueMm ?? link.drive.currentPosition });
}

/**
 * The result of a rail solve, frozen into the macro line (commands-mcp rule 6, plan-2397 second rework A). A recorded
 * `ik.target.add` / `set` / `solve` of a robot with an external axis carries the rail value the run CHOSE (`mm`; null
 * only when no rail value was found), reference, start value and authoring mode. recordedArgs
 * adds the actual joint vector on success. Legacy rows without it still solve Fixed.
 */
export interface RailFrozen { reference: number[]; startMm: number; mm: number | null; mode: 'Fixed' | 'Auto'; angles?: number[] }

/** Is `v` a well-formed {@link RailFrozen} (a recorded line is data, never trusted)? */
export function isRailFrozen(v: unknown): v is RailFrozen {
  const f = v as Partial<RailFrozen> | null | undefined;
  return !!f && typeof f === 'object' && !Array.isArray(f) && Array.isArray(f.reference) && f.reference.length === 6 && Array.from(f.reference).every((x) => typeof x === 'number' && Number.isFinite(x))
    && typeof f.startMm === 'number' && Number.isFinite(f.startMm) && (f.mm === null || (typeof f.mm === 'number' && Number.isFinite(f.mm)))
    && (f.mode === 'Fixed' || f.mode === 'Auto')
    && (!('angles' in f) || (f.mm !== null && Array.isArray(f.angles) && f.angles.length === 6
      && Array.from(f.angles).every(x => typeof x === 'number' && Number.isFinite(x))));
}

/** Solve options of a frozen rail: Fixed at the chosen value; when no value was found, preserve the frozen start
 * and authoring mode as a failed outcome without entering the Auto search again. */
export function frozenSolveOpts(f: RailFrozen): { external: { mode: 'Fixed' | 'Auto'; valueMm: number; previousMm: number }; frozenNoSolution?: boolean } {
  return f.mm !== null ? { external: { mode: 'Fixed', valueMm: f.mm, previousMm: f.startMm } }
    : { frozenNoSolution: true, external: { mode: f.mode, valueMm: f.startMm, previousMm: f.startMm } };
}

/** The solved rail choice keeps the AUTHORING mode (a frozen Fixed solve of an Auto target is still an Auto target). */
export function keepFrozenMode(solved: IkSolveOutcome, f: RailFrozen): void {
  solved.externalAxisMode = f.mode; solved.externalAxisMm = f.mm ?? f.startMm;
}

/**
 * Resolve the frozen rail of one call at its recording time: Fixed keeps the requested value, Auto runs ONE solve
 * (no budget claim, nothing written) to learn the value the run will choose. Null for a robot without an external axis.
 */
export function freezeRailSolve(robot: RVRobotIK, targetMatrixWorld: Matrix4, reference: readonly number[], want: number | undefined,
  mode: 'Fixed' | 'Auto', startMm: number, kind: PointReference['kind'] = 'own'): RailFrozen | null {
  if (!externalAxisOf(robot)) return null;
  const ref = [...reference];
  if (mode === 'Fixed') return { reference: ref, startMm, mm: startMm, mode };
  const solved: PointOutcome = solvePoint(robot, targetMatrixWorld, { seed: ref, kind }, want, { claim: false, external: { mode: 'Auto', valueMm: startMm, previousMm: startMm } });
  const mm = solved.reachable && typeof solved.externalAxisMm === 'number' && Number.isFinite(solved.externalAxisMm) ? solved.externalAxisMm : null;
  return { reference: ref, startMm, mm, mode };
}

/** Validate frozen drive values in Basis(e) without entering any solver. */
export function replayFrozenRail(robot: RVRobotIK, targetWorld: Matrix4, f: RailFrozen): IkSolveOutcome {
  const refused: IkSolveOutcome = {
    reachable: false, solveFrame: 'chain', tier: ikSolverRegistry.tier, solver: null,
    solutions: [], selectedIndex: -1, angles: null, limitRejected: 0, limitRejectedAxes: [],
    refusal: 'The frozen angles do not close against the target pose within the drive limits.',
    refusalCode: 'frozen-angles-mismatch',
  };
  if (!isRailFrozen(f) || !f.angles || f.mm === null) return {
    ...refused, refusal: 'Invalid frozen rail data.', refusalCode: 'invalid-rail-frozen',
  };
  refused.externalAxisMm = f.mm; refused.externalAxisMode = f.mode;
  const link = externalAxisOf(robot), drives = robot.getAxisDrives();
  const angles = f.angles;
  if (!link || drives.length !== 6) return refused;
  const limits = externalAxisLimits(link);
  if (limits && (f.mm < limits.lowerMm || f.mm > limits.upperMm)) return refused;
  for (let i = 0; i < 6; i++) {
    const d = drives[i];
    if (d.UseLimits && (!Number.isFinite(d.LowerLimit) || !Number.isFinite(d.UpperLimit)
        || angles[i] < d.LowerLimit || angles[i] > d.UpperLimit)) return refused;
  }
  const frame = computeExternalAxisFrame(link);
  const chain = robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
  if (!frame || !chain) return refused;
  const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
  poseInF0(frame, targetWorld, pos, quat);
  poseInBaseAt(frame, f.mm, pos, pos);
  const tcp = chainFk(chain, angles).tcp;
  if (!(positionErrorMm(tcp.pos, pos) <= .1
      && orientationErrorDeg(tcp.quat, quat) <= .05)) return refused;
  return { ...refused, reachable: true, generic: true, externalStatus: 'Ok',
    angles: [...angles], solutions: [[...angles]], selectedIndex: 0, refusal: null, refusalCode: null };
}

/** The rail part of a tool answer (empty without an external axis). */
export function railReport(solved: Solved | null): Record<string, unknown> {
  return solved && solved.externalAxisMode !== undefined ? { externalAxisMm: solved.externalAxisMm, externalAxisMode: solved.externalAxisMode } : {};
}

/** Rail fields of a NEW waypoint (empty without an external axis). */
export function railFieldsFor(robot: RVRobotIK, solved: Solved, last: RVIKTarget | null | undefined): Record<string, unknown> {
  const link = externalAxisOf(robot);
  return link ? { ExternalAxisPos: solved.externalAxisMm ?? last?.ExternalAxisPos ?? link.drive.currentPosition,
    ExternalAxisMode: solved.externalAxisMode ?? 'Fixed' } : {};
}

/** Is `field` stored by {@link railEdits} (the solved rail value and mode) on this robot? */
export function railStoresField(robot: RVRobotIK, field: string): boolean {
  return (field === 'ExternalAxisPos' || field === 'ExternalAxisMode') && externalAxisOf(robot) !== null;
}

/** The `setField` edits that store the solved rail value and mode (none without an external axis, or when nothing was solved). */
export function railEdits(robot: RVRobotIK, nodePath: string, target: RVIKTarget, solved: Solved | null, prev: unknown, moved = true,
  prevMode?: unknown): Array<{ kind: 'setField'; nodePath: string; componentType: string; fieldName: string; value: unknown; prev: unknown }> {
  if (!externalAxisOf(robot) || !moved) return [];
  return [
    { kind: 'setField', nodePath, componentType: 'IKTarget', fieldName: 'ExternalAxisPos', value: solved?.externalAxisMm ?? target.ExternalAxisPos, prev },
    { kind: 'setField', nodePath, componentType: 'IKTarget', fieldName: 'ExternalAxisMode', value: solved?.externalAxisMode ?? target.ExternalAxisMode, prev: prevMode },
  ];
}

/** Mirror the stored rail value onto the live target instance. */
export function syncLiveRail(robot: RVRobotIK, target: RVIKTarget, solved: Solved | null): void {
  if (externalAxisOf(robot)) writeLiveExternalAxis(target, solved?.externalAxisMode ?? target.ExternalAxisMode, solved?.externalAxisMm ?? target.ExternalAxisPos);
}

/** A result without a rail choice keeps the target's stored one. */
export function defaultRail(robot: RVRobotIK, target: RVIKTarget, solved: IkSolveOutcome): void {
  if (!externalAxisOf(robot)) return;
  solved.externalAxisMode ??= target.ExternalAxisMode;
  solved.externalAxisMm ??= target.ExternalAxisPos;
}

/** Show the solved rail value (preview before the joints are applied). */
export function previewRail(robot: RVRobotIK, solved: Solved): void {
  if (robotMotionRefusal(robot, editorOwnerOf(robot))) return;
  const rail = externalAxisOf(robot);
  if (!rail || solved.externalAxisMm === undefined) return;
  rail.drive.positionOverwrite = true;
  rail.drive.currentPosition = solved.externalAxisMm;
  rail.drive.applyToNode();
}
