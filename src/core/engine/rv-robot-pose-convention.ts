// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * PLC pose convention of a Robot MotionGroup (plan-2459 Phase 4b) — the ONE place
 * where an ST pose in the group's `PoseConvention` is converted to and from the
 * canonical pose of the motion core.
 *
 * Canonical pose (= `YUpEulerXYZ`, the plan-2379 pose contract of
 * `rv-robot-pose.ts`): `[x, y, z mm, rx, ry, rz deg]` in the robot-local glTF
 * frame (right-handed, Y-up), rotation R = Rx(rx)·Ry(ry)·Rz(rz) (three.js order
 * `'XYZ'`). The motion core, PCS/WCS frames and MotionTarget poses are computed in
 * this convention; only the program boundary converts.
 *
 * `ZUpEulerZYX` = the same axis mapping as the vendor program export of plan-2408
 * (`rv-robot-coord.ts` `gltfPoseToExport`): t' = M t, R' = M R M with
 * M = diag(-1, -1, 1); values `[X, Y, Z mm, A, B, C deg]` with
 * R' = Rz(A)·Ry(B)·Rx(C) (intrinsic ZYX, KUKA A/B/C, Fanuc R/P/W). A point in ST
 * therefore carries the same numbers as in the exported robot program. The
 * mapping preserves composition (E(F·P) = E(F)·E(P)), so it applies unchanged to
 * every coordinate system of the group (MCS, WCS, PCS).
 *
 * `ZUpEulerZYZ` uses that same frame with the CODESYS MC_COORD_REF rotation
 * R' = Rz(A)·Ry(B)·Rz(C). At B = 0° or 180° it returns C = 0 and A = A ± C.
 *
 * ZYX gimbal case (|cos B| < {@link POSE_GIMBAL_EPSILON}, B = ±90°): A and C are
 * coupled. The conversion defines C = 0 and puts the whole rotation about the
 * vertical axis into A, so the pose (not necessarily the input angles) is
 * reproduced. The same rule (third angle = 0) holds for the canonical XYZ order.
 *
 * Only indices 0..5 are converted; a rail value at index 6 (mm) is never touched.
 * `YUpEulerXYZ` copies the numbers unchanged (bit-identical to the behaviour
 * before plan-2459 Phase 4b). Kept out of the startup bundle like
 * `rv-robot-pose.ts`: only the lazy PLC motion code imports it.
 */

import { Euler, Quaternion, Vector3 } from 'three';

/** Pose convention of every ST pose of a Robot MotionGroup. */
export const POSE_CONVENTIONS = ['YUpEulerXYZ', 'ZUpEulerZYX', 'ZUpEulerZYZ'] as const;
export type PoseConvention = typeof POSE_CONVENTIONS[number];
export const DEFAULT_POSE_CONVENTION: PoseConvention = 'YUpEulerXYZ';
/** Gimbal threshold for |cos B| (XYZ/ZYX) or |sin B| (ZYZ). */
export const POSE_GIMBAL_EPSILON = 1e-9;

/** Authored value -> convention; anything unknown (legacy file, typo) is the default. */
export function poseConventionOf(value: unknown): PoseConvention {
  return POSE_CONVENTIONS.find(convention => convention === value) ?? DEFAULT_POSE_CONVENTION;
}

const D2R = Math.PI / 180;
const _q = new Quaternion();
const _factor = new Quaternion();
const Y_AXIS = new Vector3(0, 1, 0);
const Z_AXIS = new Vector3(0, 0, 1);
const _e = new Euler();
const _angles = [0, 0, 0];

/** Rotation-matrix elements m11..m33 of the unit quaternion `_q` (three.js formula). */
function eulerOfQuaternion(order: 'XYZ' | 'ZYX' | 'ZYZ', out: number[]): number[] {
  const { x, y, z, w } = _q;
  const m11 = 1 - 2 * (y * y + z * z), m12 = 2 * (x * y - z * w), m13 = 2 * (x * z + y * w);
  const m21 = 2 * (x * y + z * w), m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - x * w);
  const m31 = 2 * (x * z - y * w), m32 = 2 * (y * z + x * w), m33 = 1 - 2 * (x * x + y * y);
  if (order === 'XYZ') {
    // R = Rx(a)·Ry(b)·Rz(c): m13 = sin b, (m11, m12) = cos b (cos c, -sin c).
    const cos = Math.hypot(m11, m12);
    out[1] = Math.atan2(m13, cos);
    if (cos > POSE_GIMBAL_EPSILON) { out[0] = Math.atan2(-m23, m33); out[2] = Math.atan2(-m12, m11); }
    else { out[0] = Math.atan2(m32, m22); out[2] = 0; }
  } else if (order === 'ZYZ') {
    // m33 = cos B. Use the third column for sin B to retain precision near both poles.
    const sin = Math.hypot(m13, m23);
    out[1] = Math.atan2(sin, m33);
    if (sin > POSE_GIMBAL_EPSILON) { out[0] = Math.atan2(m23, m13); out[2] = Math.atan2(m32, -m31); }
    // The second column gives A+C at B=0 and A-C at B=180.
    else { out[0] = Math.atan2(-m12, m22); out[2] = 0; }
  } else {
    // R = Rz(a)·Ry(b)·Rx(c): m31 = -sin b, (m11, m21) = cos b (cos a, sin a).
    const cos = Math.hypot(m11, m21);
    out[1] = Math.atan2(-m31, cos);
    if (cos > POSE_GIMBAL_EPSILON) { out[0] = Math.atan2(m21, m11); out[2] = Math.atan2(m32, m33); }
    else { out[0] = Math.atan2(-m12, m22); out[2] = 0; }
  }
  return out;
}

/** Apply E⁻¹ = E (M = diag(-1,-1,1) = Rz(180°)) to `_q`: R = M R' M is q = (-x, -y, z, w). */
function mirrorQuaternion(): void { _q.set(-_q.x, -_q.y, _q.z, _q.w); }

/**
 * ST pose in `convention` -> canonical pose (mm, Euler XYZ deg, Y-up glTF).
 * `out` may be `pose` itself (in place). Indices >= 6 are left as they are.
 */
export function poseFromConvention<T extends number[] | Float64Array>(pose: ArrayLike<number>, convention: PoseConvention, out: T): T {
  switch (convention) {
    case 'ZUpEulerZYX':
      _q.setFromEuler(_e.set(pose[5] * D2R, pose[4] * D2R, pose[3] * D2R, 'ZYX'));
      break;
    case 'ZUpEulerZYZ':
      _q.setFromAxisAngle(Z_AXIS, pose[3] * D2R)
        .multiply(_factor.setFromAxisAngle(Y_AXIS, pose[4] * D2R))
        .multiply(_factor.setFromAxisAngle(Z_AXIS, pose[5] * D2R));
      break;
    case 'YUpEulerXYZ':
    default:
      if (out !== pose) for (let i = 0; i < 6; i++) out[i] = pose[i];
      return out;
  }
  const X = pose[0], Y = pose[1], Z = pose[2];
  mirrorQuaternion();
  const e = eulerOfQuaternion('XYZ', _angles);
  out[0] = -X; out[1] = -Y; out[2] = Z;
  out[3] = e[0] / D2R; out[4] = e[1] / D2R; out[5] = e[2] / D2R;
  return out;
}

/**
 * Canonical pose (mm, Euler XYZ deg, Y-up glTF) -> ST pose in `convention`.
 * `out` may be `pose` itself (in place). Indices >= 6 are left as they are.
 */
export function poseToConvention<T extends number[] | Float64Array>(pose: ArrayLike<number>, convention: PoseConvention, out: T): T {
  let order: 'ZYX' | 'ZYZ';
  switch (convention) {
    case 'ZUpEulerZYX': order = 'ZYX'; break;
    case 'ZUpEulerZYZ': order = 'ZYZ'; break;
    case 'YUpEulerXYZ':
    default:
      if (out !== pose) for (let i = 0; i < 6; i++) out[i] = pose[i];
      return out;
  }
  const x = pose[0], y = pose[1], z = pose[2];
  _q.setFromEuler(_e.set(pose[3] * D2R, pose[4] * D2R, pose[5] * D2R, 'XYZ'));
  mirrorQuaternion();
  const e = eulerOfQuaternion(order, _angles); // [A, B, C]
  out[0] = -x; out[1] = -y; out[2] = z;
  out[3] = e[0] / D2R; out[4] = e[1] / D2R; out[5] = e[2] / D2R;
  return out;
}
