// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-axis-angle-utils.ts — one axis value, one drive, one answer: may the axis
 * stand there, and in which representation?
 *
 * A rotational axis has infinitely many representations of the same physical
 * pose (`angle + k·360`). Everything downstream of a solver therefore asks two
 * different questions that used to be one:
 *
 * - *Which representation keeps the motion continuous?* — {@link axisTargetPosition},
 *   the replay's question: pick the turn nearest to where the axis already is.
 * - *Is ANY representation inside the joint limits?* — {@link limitRespectingAxisPosition},
 *   the authoring question (plan-772 Phase 5). `null` is a genuine joint-limit
 *   violation, not a rounding problem, and a caller that writes a drive through
 *   `positionOverwrite` (every IK preview and the LIN replay) bypasses the
 *   drive's own limit clamp (`rv-drive.ts` — the `positionOverwrite` branch
 *   returns long before `UseLimits` is applied), so it has to ask.
 *
 * {@link limitFeasibleAngle} is the single search both are built on, so the
 * selection filter and the replay unwrap can never disagree about which
 * representations exist.
 */

import type { RVDrive } from './rv-drive';
import { isRotation } from './rv-coordinate-utils';

/** Drive fields needed by the shared axis-angle conversion. */
export type AxisAngleDrive = Pick<
  RVDrive,
  'Direction' | 'UseLimits' | 'LowerLimit' | 'UpperLimit' | 'currentPosition'
>;

/** Just the limit window of a drive — all {@link limitFeasibleAngle} needs. */
export type AxisLimits = Pick<AxisAngleDrive, 'UseLimits' | 'LowerLimit' | 'UpperLimit'>;

/** Is this exact value inside the limit window (no representation shift)? */
function withinLimits(value: number, limits: AxisLimits): boolean {
  return Number.isFinite(value) && (!limits.UseLimits || (value >= limits.LowerLimit && value <= limits.UpperLimit));
}

/**
 * The whole-turn representation of `angle` nearest to `reference` that the
 * limits allow, or `null` when no representation fits. The turn bounds are
 * derived from the limits, including windows many turns from the reference.
 */
export function limitFeasibleAngle(
  angle: number,
  reference: number,
  limits: AxisLimits,
): number | null {
  if (!Number.isFinite(angle) || !Number.isFinite(reference)) return null;
  const lowerTurn = limits.UseLimits ? Math.ceil((limits.LowerLimit - angle) / 360) : -Infinity;
  const upperTurn = limits.UseLimits ? Math.floor((limits.UpperLimit - angle) / 360) : Infinity;
  if (Number.isNaN(lowerTurn) || Number.isNaN(upperTurn) || lowerTurn > upperTurn) return null;
  const nearest = (reference - angle) / 360;
  const below = Math.max(lowerTurn, Math.min(upperTurn, Math.floor(nearest)));
  const above = Math.max(lowerTurn, Math.min(upperTurn, Math.ceil(nearest)));
  // On an exact half-turn tie prefer the raw value, then the smallest shift.
  const turn = Math.abs(below - nearest) < Math.abs(above - nearest) ? below
    : Math.abs(above - nearest) < Math.abs(below - nearest) ? above
      : Math.abs(below) <= Math.abs(above) ? below : above;
  const candidate = angle + turn * 360;
  return withinLimits(candidate, limits) ? candidate : null;
}

/**
 * Return the whole-turn representation nearest to `reference` within limits.
 *
 * A missing representation is a refusal, including for legacy replay values.
 */
export function unwrapAngleToReference(
  angle: number,
  reference: number,
  drive: AxisLimits,
): number | null {
  return limitFeasibleAngle(angle, reference, drive);
}

/** Convert one baked axis value to the command representation for a drive. */
export function axisTargetPosition(
  angle: number,
  drive: AxisAngleDrive,
  reference = drive.currentPosition,
): number | null {
  return isRotation(drive.Direction)
    ? unwrapAngleToReference(angle, reference, drive)
    : withinLimits(angle, drive) ? angle : null;
}

/**
 * The value an authoring caller may command for this axis, or `null` when the
 * drive's limits refuse the pose outright.
 *
 * Deliberately narrower than {@link axisTargetPosition}: a value the limits
 * already accept is returned UNCHANGED, so the solver's own branch identity
 * survives the preview and nothing that passes today starts moving a turn. Only
 * a value the limits refuse is shifted to the nearest representation they do
 * accept — and a `null` means no representation fits at all.
 */
export function limitRespectingAxisPosition(
  angle: number,
  drive: AxisAngleDrive,
  reference = drive.currentPosition,
): number | null {
  if (withinLimits(angle, drive)) return angle;
  // A linear axis has exactly one representation — out of limits is out.
  if (!isRotation(drive.Direction)) return null;
  return limitFeasibleAngle(angle, reference, drive);
}

/**
 * Index of the first axis whose drive limits refuse `angles[i]` in every
 * representation, or -1 when the whole configuration is admissible.
 *
 * Fewer drives than angles is not a violation — the extra angles have no axis
 * to constrain them (a rig with fewer than six drives is reported elsewhere).
 */
export function firstLimitViolation(
  angles: readonly number[],
  drives: readonly AxisAngleDrive[],
  reference?: readonly number[],
): number {
  const n = Math.min(angles.length, drives.length);
  for (let i = 0; i < n; i++) {
    const drive = drives[i];
    const ref = reference?.[i] ?? drive.currentPosition;
    if (axisTargetPosition(angles[i], drive, ref) === null) return i;
  }
  return -1;
}

/** Validate exact axis count and finite values. An explicit all-zero pose is valid. */
export function validateAxisPos(axisPos: unknown, axisCount: number): axisPos is readonly number[] {
  return Number.isInteger(axisCount)
    && axisCount >= 0
    && Array.isArray(axisPos)
    && axisPos.length === axisCount
    && axisPos.every((value) => typeof value === 'number' && Number.isFinite(value));
}

/** Validate and convert a complete pose into `out` (reusable by hot callers). */
export function resolveAxisPositions(
  axisPos: unknown,
  drives: readonly AxisAngleDrive[],
  out: number[] = [],
  reference?: readonly number[],
): number[] | null {
  if (!validateAxisPos(axisPos, drives.length)) return null;
  // Validate every axis before changing even the caller's reusable output.
  for (let i = 0; i < drives.length; i++) {
    if (axisTargetPosition(axisPos[i], drives[i], reference?.[i]) === null) return null;
  }
  out.length = drives.length;
  for (let i = 0; i < drives.length; i++) out[i] = axisTargetPosition(axisPos[i], drives[i], reference?.[i])!;
  return out;
}
