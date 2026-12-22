// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Quaternion, Vector3 } from 'three';
import { chainFk, type Vec3 } from './rv-robot-fk';
import { isSerialChain, type JointChainParams } from './rv-ik-solver';
import { currentDriveAngles, solveRobotToWorldPose } from './rv-ik-authoring';
import { solveRobotToWorldPoseProbe } from './rv-ik-probe';
import { externalAxisOf } from './rv-external-axis-link';
import { readWorldMatrix } from './rv-collision-pose-check';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVDrive } from './rv-drive';

/** Same write-free solve for authored path points and PLC MotionTargets. */
export function solveRobotReachProbe(robot: RVRobotIK, world: Matrix4, seed: readonly number[] | null,
  railValueMm = 0) {
  return externalAxisOf(robot)
    ? solveRobotToWorldPose(robot, world, seed, undefined, { claim: false, external: { mode: 'Fixed', valueMm: railValueMm } })
    : solveRobotToWorldPoseProbe(robot, readWorldMatrix(robot.node), world, seed ?? currentDriveAngles(robot));
}

export function nearJointLimits(drives: readonly RVDrive[], chain: JointChainParams | null, angles: readonly number[]) {
  return drives.flatMap((drive, i) => {
    const margin = Math.min(angles[i] - drive.LowerLimit, drive.UpperLimit - angles[i]);
    return drive.UseLimits && margin < 5 ? [{ axis: i + 1,
      ...(isSerialChain(chain) && chain.axisKind[i] === 1 ? { marginMm: margin } : { marginDeg: margin }) }] : [];
  });
}

/** One-sided Jacobi SVD avoids squaring the condition number through J^T J.
 * Columns are orthogonalized in place; no dependency or fixed robot geometry. */
export function singularValues6(matrix: number[][]): number[] {
  // A 6x7 Jacobian has six singular values. Orthogonalize the shorter dimension
  // so the redundant joint does not register as a permanent singularity.
  const a = matrix[0]?.length > matrix.length
    ? matrix[0].map((_, i) => matrix.map(row => row[i]))
    : matrix.map(row => [...row]);
  const columns = a[0]?.length ?? 0;
  const rows = a.length;
  for (let sweep = 0; sweep < 60; sweep++) {
    let changed = false;
    for (let p = 0; p < columns - 1; p++) for (let q = p + 1; q < columns; q++) {
      let aa = 0, bb = 0, ab = 0;
      for (let r = 0; r < rows; r++) { aa += a[r][p] ** 2; bb += a[r][q] ** 2; ab += a[r][p] * a[r][q]; }
      if (Math.abs(ab) <= 1e-14 * Math.sqrt(aa * bb)) continue;
      changed = true;
      const tau = (bb - aa) / (2 * ab);
      const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t), s = c * t;
      for (let r = 0; r < rows; r++) { const x = a[r][p], y = a[r][q]; a[r][p] = c * x - s * y; a[r][q] = s * x + c * y; }
    }
    if (!changed) break;
  }
  return Array.from({ length: columns }, (_, c) => Math.hypot(...a.map(row => row[c]))).sort((a, b) => a - b);
}

/** Central differences: translational rows m/rad, rotational rows rad/rad.
 * Quaternion logarithm uses the shortest relative rotation in the base frame.
 * Near labels are diagnostics: wrist |q5| modulo 180 <5deg; otherwise sigmaMin
 * <1e-3, shoulder if the TCP is within 5cm of A1's line, elbow otherwise.
 * The latter names are geometric heuristics, not OPW-specific proofs. */
export function singularity(chain: JointChainParams, angles: readonly number[]) {
  const count = isSerialChain(chain) ? chain.axisCount : 6;
  const h = 1e-5, jac = Array.from({ length: 6 }, () => new Array<number>(count).fill(0));
  for (let c = 0; c < count; c++) {
    const delta = h * (isSerialChain(chain) && chain.axisKind[c] === 1 ? 1000 : 180 / Math.PI);
    const plus = [...angles], minus = [...angles]; plus[c] += delta; minus[c] -= delta;
    const a = chainFk(chain, plus).tcp, b = chainFk(chain, minus).tcp;
    for (let r = 0; r < 3; r++) jac[r][c] = (a.pos[r] - b.pos[r]) / (2 * h);
    const dq = new Quaternion(...a.quat).multiply(new Quaternion(...b.quat).invert()).normalize();
    if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
    const n = Math.hypot(dq.x, dq.y, dq.z), k = n > 1e-15 ? 2 * Math.atan2(n, dq.w) / n / (2 * h) : 1 / h;
    jac[3][c] = dq.x * k; jac[4][c] = dq.y * k; jac[5][c] = dq.z * k;
  }
  const values = singularValues6(jac), wristAngleDeg = count === 6 ? Math.abs(((angles[4] + 180) % 360 + 360) % 360 - 180) : null;
  const fk = chainFk(chain, angles);
  const dir = new Vector3(...Array.from(chain.axisDir.slice(0, 3)) as Vec3).applyQuaternion(new Quaternion(...fk.frames[0].quat));
  const radius = new Vector3(...fk.tcp.pos).sub(new Vector3(...fk.frames[0].pos)).cross(dir).length();
  return { minSingularValue: values[0], manipulability: values.reduce((a, b) => a * b, 1), wristAngleDeg,
    near: wristAngleDeg !== null && Math.min(wristAngleDeg, 180 - wristAngleDeg) < 5 ? 'wrist' : values[0] < 1e-3 ? (radius < 0.05 ? 'shoulder' : 'elbow') : null };
}

