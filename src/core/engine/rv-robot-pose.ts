// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * PLC motion pose contract (plan-2379): the two conversions between the PLC pose
 * numbers and the solver's `'chain'` frame. Kept out of `rv-coordinate-utils.ts`
 * so that the startup bundle does not carry them; only lazy code (the PLC motion
 * kernel and the RobotIK pose row) imports this module.
 */

import { Euler, Quaternion } from 'three';

/** A pose in the chain (robot-local glTF) frame: metres + quaternion `[x, y, z, w]`. */
export interface ChainPose {
  pos: [number, number, number];
  quat: [number, number, number, number];
}

const POSE_D2R = Math.PI / 180;
const _poseEuler = new Euler();
const _poseQuat = new Quaternion();

/**
 * Convert a PLC motion pose to the solver's `'chain'` frame (plan-2379).
 *
 * `pose` holds the numbers the Inspector shows for a node directly below the
 * `RobotIK` node: `[0..2]` local position in millimetres (the Inspector shows
 * metres), `[3..5]` local rotation as Euler X, Y, Z in degrees in the three.js
 * order `'XYZ'`. There is NO frame change: the chain frame is the robot-local
 * glTF frame, only mm → m and Euler → quaternion. Pass `out` on hot paths to
 * avoid allocation.
 */
export function poseToChain(pose: ArrayLike<number>, out: ChainPose = { pos: [0, 0, 0], quat: [0, 0, 0, 1] }): ChainPose {
  out.pos[0] = pose[0] / 1000; out.pos[1] = pose[1] / 1000; out.pos[2] = pose[2] / 1000;
  _poseQuat.setFromEuler(_poseEuler.set(pose[3] * POSE_D2R, pose[4] * POSE_D2R, pose[5] * POSE_D2R, 'XYZ'));
  out.quat[0] = _poseQuat.x; out.quat[1] = _poseQuat.y; out.quat[2] = _poseQuat.z; out.quat[3] = _poseQuat.w;
  return out;
}

/**
 * Inverse of {@link poseToChain}: chain-frame metres + quaternion to the six
 * Inspector numbers (mm, Euler XYZ degrees). Writes into `out` when given.
 */
export function chainToPose(pos: ArrayLike<number>, quat: ArrayLike<number>, out: number[] = [0, 0, 0, 0, 0, 0]): number[] {
  _poseEuler.setFromQuaternion(_poseQuat.set(quat[0], quat[1], quat[2], quat[3]), 'XYZ');
  out[0] = pos[0] * 1000; out[1] = pos[1] * 1000; out[2] = pos[2] * 1000;
  out[3] = _poseEuler.x / POSE_D2R; out[4] = _poseEuler.y / POSE_D2R; out[5] = _poseEuler.z / POSE_D2R;
  return out;
}
