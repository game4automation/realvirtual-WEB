// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Derived presentation only. Import from a lazy feature, never a startup entry.
 * Six revolute joints, rigid metre-based chain, right-handed FK coordinates.
 * Labels describe the geometry below, not a manufacturer's configuration bits.
 */
import { isSerialChain, type JointChainParams } from './rv-ik-solver';
import { isRotation } from './rv-coordinate-utils';
import { isReleased } from '../rv-release-gate';
import type { AxisAngleDrive } from './rv-axis-angle-utils';
import {
  chainFk, quatRotate, vecCross, vecDot, vecLength, vecNormalize,
  vecRejectFrom, vecSub, type Vec3,
} from './rv-robot-fk';

/** Numerical geometry/reference bands. FK internally uses m. Do not widen these. */
export const ARM_FLAGS_DISTANCE_TOLERANCE_MM = 0.01;
export const ARM_FLAGS_ANGLE_TOLERANCE_RAD = 1e-4;
export const ARM_FLAGS_ANGLE_TOLERANCE_DEG = ARM_FLAGS_ANGLE_TOLERANCE_RAD * 180 / Math.PI;
const SIN_TOL = Math.sin(ARM_FLAGS_ANGLE_TOLERANCE_RAD);
const LENGTH_TOL = ARM_FLAGS_DISTANCE_TOLERANCE_MM / 1000;
const UNIT_TOL = 1e-6;

/** Inclusive presentation bands, applied only to the derived s/e/h metrics. */
export const ARM_FLAGS_DISPLAY_DISTANCE_TOLERANCE_MM = 1;
export const ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_DEG = 0.5;
export const ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_RAD = ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_DEG * Math.PI / 180;
const DISPLAY_SIN_TOL = Math.sin(ARM_FLAGS_DISPLAY_ANGLE_TOLERANCE_RAD);

export const AXIS_LIMIT_PROXIMITY_RANGE_FRACTION = 0.05;
export const AXIS_LIMIT_PROXIMITY_MAX_DEG = 5;
export const AXIS_LIMIT_PROXIMITY_MAX_MM = 5;

export interface ArmConfigurationMetrics {
  /** Reason for refusing the input; individual geometric dead bands use null. */
  refusal: string | null;
  wristReference: 'spherical' | 'offset-a4-a5' | 'undetermined';
  wristPointM: Vec3 | null;
  wristLineGapMm: number | null;
  wristToAxis6Mm: number | null;
  forwardDirection: Vec3 | null;
  armNormal: Vec3 | null;
  shoulderProjectionMm: number | null;
  shoulderRadiusMm: number | null;
  upperArmLengthMm: number | null;
  forearmLengthMm: number | null;
  /** (unit upper x unit forearm) dot oriented A2; dimensionless. */
  elbowSignedSin: number | null;
  /** |unit A4 x unit A6| and its signed projection on unit A5. */
  wristCrossSin: number | null;
  wristSignedSin: number | null;
}

export interface ArmConfigurationLabels {
  shoulder: 'front' | 'back' | 'undetermined';
  elbow: 'up' | 'down' | 'undetermined';
  wrist: 'flip' | 'noflip' | 'undetermined';
}

export interface ArmConfigurationFlags extends ArmConfigurationLabels {
  metrics: ArmConfigurationMetrics;
}

/** The label output boundary. Classification and limit warnings stay ungated.
 * Undefined lets a lazy presentation consumer fall back to "Solution n".
 */
export function armConfigurationLabels(flags: ArmConfigurationFlags): ArmConfigurationLabels | undefined {
  if (!isReleased('robot.armConfiguration')) return undefined;
  return { shoulder: flags.shoulder, elbow: flags.elbow, wrist: flags.wrist };
}

export interface AxisLimitProximity {
  /** Zero-based index in the supplied drives and concrete solution values. */
  axisIndex: number;
  unit: 'deg' | 'mm';
  /** Absolute physical distances, without angle wrapping; null for an inactive side. */
  lowerDistance: number | null;
  upperDistance: number | null;
  threshold: number | null;
  nearLimit: boolean;
}

/** Read actual authored drive limits, never chain.jointLimits (solver defaults).
 * Supply an external rail alongside its solution value in mm, in the same order.
 * Infinite bounds disable that side; a one-sided range uses the 5 deg/mm cap.
 * D6 uses a strict threshold. A fixed axis has a zero-width band: only its
 * exact physical stop is near. No drive, solution or document is modified.
 */
export function axisLimitProximity(
  drives: readonly Pick<AxisAngleDrive, 'Direction' | 'UseLimits' | 'LowerLimit' | 'UpperLimit'>[],
  driveValues: readonly number[],
): AxisLimitProximity[] {
  return drives.map((drive, axisIndex) => {
    const unit = isRotation(drive.Direction) ? 'deg' : 'mm';
    const out: AxisLimitProximity = { axisIndex, unit, lowerDistance: null,
      upperDistance: null, threshold: null, nearLimit: false };
    const value = driveValues[axisIndex];
    if (!drive.UseLimits || !Number.isFinite(value) || drive.LowerLimit > drive.UpperLimit) return out;
    const lower = Number.isFinite(drive.LowerLimit), upper = Number.isFinite(drive.UpperLimit);
    if (!lower && !upper) return out;
    if (lower) out.lowerDistance = Math.abs(value - drive.LowerLimit);
    if (upper) out.upperDistance = Math.abs(value - drive.UpperLimit);
    const cap = unit === 'deg' ? AXIS_LIMIT_PROXIMITY_MAX_DEG : AXIS_LIMIT_PROXIMITY_MAX_MM;
    out.threshold = lower && upper
      ? Math.min((drive.UpperLimit - drive.LowerLimit) * AXIS_LIMIT_PROXIMITY_RANGE_FRACTION, cap) : cap;
    const distance = Math.min(out.lowerDistance ?? Infinity, out.upperDistance ?? Infinity);
    out.nearLimit = out.threshold === 0 ? distance === 0 : distance < out.threshold;
    return out;
  });
}

/** An axis LINE has no sign. Fix the local gauge explicitly: largest absolute
 * component positive, ties X then Y then Z. Negating axisDir (ReverseDirection)
 * therefore never changes this physical direction. Rotation about this axis
 * folded into Home (Drive.Offset) also leaves the direction unchanged.
 */
function physicalLocalAxis(chain: JointChainParams, i: number): Vec3 {
  const v: Vec3 = Array.from(chain.axisDir.subarray(i * 3, i * 3 + 3)) as Vec3;
  let k = 0;
  for (let j = 1; j < 3; j++) if (Math.abs(v[j]) > Math.abs(v[k])) k = j;
  return v[k] < 0 ? [-v[0], -v[1], -v[2]] : v;
}

function empty(): ArmConfigurationFlags {
  return { shoulder: 'undetermined', elbow: 'undetermined', wrist: 'undetermined', metrics: {
    refusal: null, wristReference: 'undetermined', wristPointM: null,
    wristLineGapMm: null, wristToAxis6Mm: null, forwardDirection: null, armNormal: null,
    shoulderProjectionMm: null, shoulderRadiusMm: null,
    upperArmLengthMm: null, forearmLengthMm: null, elbowSignedSin: null,
    wristCrossSin: null, wristSignedSin: null,
  } };
}

/** Classify final DRIVE values, after solver conversion/filtering/normalization.
 * No IK, slot identity, tool pose, document mutation or cached home pose.
 * Home rotations must already include Drive.Offset, as in chainFromAxisDrives.
 */
export function classifyArmConfiguration(chain: JointChainParams, driveValues: readonly number[]): ArmConfigurationFlags {
  const out = empty(), m = out.metrics;
  if (driveValues.length !== 6 || !Array.from(driveValues).every(Number.isFinite)
      || chain.axisHomePos.length !== 18 || chain.axisHomeRot.length !== 24 || chain.axisDir.length !== 18
      || ![chain.axisHomePos, chain.axisHomeRot, chain.axisDir].every(a => Array.from(a).every(Number.isFinite))
      || (isSerialChain(chain) && (chain.axisCount !== 6 || chain.axisKind.length !== 6 || Array.from(chain.axisKind).some(k => k !== 0)))) {
    m.refusal = 'Expected six finite revolute drive values and home frames';
    return out;
  }
  for (let i = 0; i < 6; i++) {
    if (Math.abs(Math.hypot(...chain.axisDir.subarray(i * 3, i * 3 + 3)) - 1) > UNIT_TOL
        || Math.abs(Math.hypot(...chain.axisHomeRot.subarray(i * 4, i * 4 + 4)) - 1) > UNIT_TOL) {
      m.refusal = 'Expected unit joint directions and home quaternions';
      return out;
    }
  }
  const frames = chainFk(chain, driveValues).frames;
  const p = frames.map(f => f.pos);
  const a = frames.map((f, i) => vecNormalize(quatRotate(f.quat, physicalLocalAxis(chain, i))));

  // W is the midpoint of the shortest A4--A5 segment, even with an offset A6.
  const uv = vecDot(a[3], a[4]), den = vecLength(vecCross(a[3], a[4])) ** 2;
  if (den > SIN_TOL ** 2) {
    const w = vecSub(p[4], p[3]);
    const s = (vecDot(w, a[3]) - uv * vecDot(w, a[4])) / den;
    const t = (uv * vecDot(w, a[3]) - vecDot(w, a[4])) / den;
    const b: Vec3 = p[3].map((v, k) => v + s * a[3][k]) as Vec3;
    const c: Vec3 = p[4].map((v, k) => v + t * a[4][k]) as Vec3;
    const wrist = b.map((v, k) => (v + c[k]) / 2) as Vec3;
    m.wristPointM = wrist;
    m.wristLineGapMm = vecLength(vecSub(b, c)) * 1000;
    m.wristToAxis6Mm = vecLength(vecRejectFrom(vecSub(wrist, p[5]), a[5])) * 1000;
    m.wristReference = m.wristLineGapMm <= ARM_FLAGS_DISTANCE_TOLERANCE_MM
      && m.wristToAxis6Mm <= ARM_FLAGS_DISTANCE_TOLERANCE_MM ? 'spherical' : 'offset-a4-a5';
  }

  // A1 points toward the shoulder's axial height, if that fixes its sign.
  // The A2 normal points along z1 x (radial A1->A2). Without a shoulder
  // offset use the transverse home forearm, carried by J1 alone. Using the
  // current forearm would reverse the reference on an overhead solution.
  const z = a[0], v12 = vecSub(p[1], p[0]);
  if (vecDot(z, v12) < -LENGTH_TOL) for (let k = 0; k < 3; k++) z[k] *= -1;
  const n = a[1];
  const radialAxis = vecCross(n, z);
  let side = vecDot(radialAxis, v12);
  if (Math.abs(side) <= LENGTH_TOL) {
    const home = chainFk(chain, [driveValues[0]]).frames;
    const fore = vecSub(home[4].pos, home[2].pos);
    side = vecDot(radialAxis, fore);
    if (Math.abs(side) <= Math.max(LENGTH_TOL, Math.abs(vecDot(z, fore)))) {
      // An upright home has no reliable radial projection. Fix the sign
      // in the rotating base frame (dominant component, X/Y/Z tie order).
      const [x, y, z1, w] = frames[0].quat;
      const local = quatRotate([-x, -y, -z1, w], radialAxis);
      side = local.reduce((best, v) => Math.abs(v) > Math.abs(best) ? v : best);
    }
  }
  if (side < -LENGTH_TOL) for (let k = 0; k < 3; k++) n[k] *= -1;
  // Only an ortho-parallel arm has these shoulder/elbow meanings. Wrist is
  // independent and remains classifiable if the arm geometry is unsupported.
  const armValid = Math.abs(vecDot(z, n)) <= SIN_TOL
    && vecLength(vecCross(n, a[2])) <= SIN_TOL;
  if (armValid) {
    const forward = vecNormalize(vecCross(n, z));
    m.forwardDirection = forward; m.armNormal = n;
    if (m.wristPointM) {
      const radial = vecRejectFrom(vecSub(m.wristPointM, p[0]), z);
      m.shoulderRadiusMm = vecLength(radial) * 1000;
      m.shoulderProjectionMm = vecDot(radial, forward) * 1000;
      if (m.shoulderRadiusMm > ARM_FLAGS_DISTANCE_TOLERANCE_MM
          && Math.abs(m.shoulderProjectionMm) > ARM_FLAGS_DISPLAY_DISTANCE_TOLERANCE_MM) {
        out.shoulder = m.shoulderProjectionMm > 0 ? 'front' : 'back';
      }
      const upper = vecSub(p[2], p[1]), fore = vecSub(m.wristPointM, p[2]);
      m.upperArmLengthMm = vecLength(upper) * 1000;
      m.forearmLengthMm = vecLength(fore) * 1000;
      if (m.upperArmLengthMm > ARM_FLAGS_DISTANCE_TOLERANCE_MM
          && m.forearmLengthMm > ARM_FLAGS_DISTANCE_TOLERANCE_MM) {
        m.elbowSignedSin = vecDot(vecCross(vecNormalize(upper), vecNormalize(fore)), n);
        if (Math.abs(m.elbowSignedSin) > DISPLAY_SIN_TOL) out.elbow = m.elbowSignedSin > 0 ? 'up' : 'down';
      }
    }
  }
  const cross = vecCross(a[3], a[5]);
  m.wristCrossSin = vecLength(cross);
  m.wristSignedSin = vecDot(cross, a[4]);
  if (m.wristCrossSin > SIN_TOL && Math.abs(m.wristSignedSin) > DISPLAY_SIN_TOL) {
    out.wrist = m.wristSignedSin > 0 ? 'noflip' : 'flip';
  }
  return out;
}
