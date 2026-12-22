// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-fk.ts — forward kinematics of a derived joint chain (plan-773 Phase 1).
 *
 * `web_robot_verify_fk` is the web pendant of Unity's `ik_verify_fk`
 * (`Packages/io.realvirtual.professional/Runtime/IK/IKTools.cs`), and it needs
 * the ONE thing that was so far only written down inside a test: forward
 * kinematics over a {@link JointChainParams}.
 *
 * ## The convention is not a choice
 *
 * This is the same composition the Rust solver's `compute_fk` performs and the
 * same one `tests/ik-cobot-glb-chain.test.ts` has been asserting against the
 * real export since plan-233: per axis, the HOME local transform of the axis
 * node followed by the joint rotation about the axis' own local direction,
 * accumulated down the chain, with the TCP offset applied last in the final
 * frame.
 *
 *     g₀ = home₀ · R(dir₀, q₀)
 *     gᵢ = gᵢ₋₁ · homeᵢ · R(dirᵢ, qᵢ)
 *     tcp = g₅ · tcpLocal
 *
 * It is written here, in production code, rather than copied into each caller,
 * because the two existing copies (the Rust core and the test) cannot check
 * each other and a third hand-rolled copy in an MCP tool would be a third
 * convention to keep in step.
 *
 * ## Frame
 *
 * The chain lives in the glTF/three frame — `IKSolveFrame` `'chain'` of the
 * frame contract in `rv-ik-solver.ts`. So does everything this module returns.
 * A caller comparing against a Unity-frame pose mirrors explicitly through
 * `mirrorPositionGltfUnity` / `mirrorQuaternionGltfUnity`; this module never
 * guesses a frame, and `targetPoseInBase(..., 'chain')` is what produces the
 * pose to compare with.
 *
 * Pure arithmetic on plain tuples: no three.js objects; an optional retained
 * output avoids allocations in solve loops. Testable in a `*.node.test.ts`.
 */

import { isSerialChain, type JointChainParams } from './rv-ik-solver';
import { mirrorPositionGltfUnity, mirrorQuaternionGltfUnity, mirrorPositionRightHandedPieper, mirrorQuaternionRightHandedPieper } from './rv-coordinate-utils';

/** Quaternion as the house writes it: `[x, y, z, w]` (see `OpwParams.toolOffset`). */
export type Quat = [number, number, number, number];
/** A vector / position triple in meters. */
export type Vec3 = [number, number, number];

/** A pose in the chain's base (robot-local) frame, meters + quaternion. */
export interface RobotPose {
  pos: Vec3;
  quat: Quat;
}

/** Translate a pose in its own orientation, without allocating a rotated vector. */
export function translatePoseLocal(pos: Vec3, quat: Quat, offset: Vec3, factor: number): void {
  const [x, y, z, w] = quat, [vx, vy, vz] = offset;
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  pos[0] += factor * (vx + w * tx + y * tz - z * ty);
  pos[1] += factor * (vy + w * ty + z * tx - x * tz);
  pos[2] += factor * (vz + w * tz + x * ty - y * tx);
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const _prismaticDelta: Vec3 = [0, 0, 0];

/** Hamilton product `a · b`, both `[x, y, z, w]`; out may alias either input. */
export function quatMul(a: Quat, b: Quat, out?: Quat): Quat {
  const values: Quat = out ?? [0, 0, 0, 1];
  const x = a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1];
  const y = a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0];
  const z = a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3];
  const w = a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2];
  values[0] = x; values[1] = y; values[2] = z; values[3] = w;
  return values;
}

/** Rotation of `rad` about the (unit) `axis`. */
export function quatAxisAngle(axis: Vec3, rad: number): Quat {
  const h = rad * 0.5;
  const s = Math.sin(h);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)];
}

/** `q · v · q⁻¹` — rotate a vector by a quaternion. */
export function quatRotate(q: Quat, v: Vec3, out?: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  const values: Vec3 = out ?? [0, 0, 0];
  values[0] = v[0] + w * tx + (y * tz - z * ty);
  values[1] = v[1] + w * ty + (z * tx - x * tz);
  values[2] = v[2] + w * tz + (x * ty - y * tx);
  return values;
}

/** Euclidean distance between two positions, in MILLIMETERS (the unit every report uses). */
export function positionErrorMm(a: Vec3, b: Vec3, baseElements?: ArrayLike<number>): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  if (baseElements) {
    const e = baseElements;
    return Math.hypot(e[0] * dx + e[4] * dy + e[8] * dz,
      e[1] * dx + e[5] * dy + e[9] * dz, e[2] * dx + e[6] * dy + e[10] * dz) * 1000;
  }
  return Math.sqrt(dx * dx + dy * dy + dz * dz) * 1000;
}

/**
 * Angle between two orientations in degrees, tolerant of the quaternion double
 * cover (`q` and `-q` are the same rotation, and a solver may return either).
 */
export function orientationErrorDeg(a: Quat, b: Quat): number {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, dot)) * RAD2DEG;
}

/** Per-axis frame of an FK evaluation: where that joint sits and how it is turned. */
export interface ChainFkFrame {
  /** Axis index in chain order. */
  axis: number;
  /** Origin of the axis frame, robot-local meters. */
  pos: Vec3;
  /** Orientation of the axis frame. */
  quat: Quat;
}

/** What one FK evaluation produced. */
export interface ChainFkResult {
  /** The TCP pose, or the effective Unity target pose when pieperFlange is set. */
  tcp: RobotPose;
  /** The last-axis flange pose, BEFORE the TCP offset — Unity's `fkFlangePos` pendant. */
  flange: RobotPose;
  /** One entry per axis, in order — the pendant of `ik_verify_fk`'s `framePositionsDH`. */
  frames: ChainFkFrame[];
}

/**
 * Forward kinematics at N drive values (degrees for R, physical mm for P).
 *
 * A missing or non-finite angle is treated as 0 rather than producing `NaN`
 * silently: a caller that hands in an unsolved `AxisPos` gets the home pose and
 * can see it, which is the behaviour the replay has.
 * With a createChainFkResult() output, evaluation allocates nothing. A Pieper
 * Flange chain maps the final TCP back to Unity target semantics; its physical
 * flange and joint frames remain available unchanged in the same result.
 */
export function chainFk(chain: JointChainParams, anglesDeg: readonly number[], out = createChainFkResult(isSerialChain(chain) ? chain.axisCount : 6)): ChainFkResult {
  const count = isSerialChain(chain) ? chain.axisCount : 6;
  while (out.frames.length < count) out.frames.push({ axis: out.frames.length, pos: [0, 0, 0], quat: [0, 0, 0, 1] });
  out.frames.length = count;
  for (let i = 0; i < count; i++) {
    const frame = out.frames[i], p = frame.pos, q = frame.quat;
    for (let k = 0; k < 3; k++) p[k] = chain.axisHomePos[i * 3 + k];
    // home_i * R(dir_i, angle_i), evaluated into the retained frame.
    const h = (Number.isFinite(anglesDeg[i]) ? anglesDeg[i] : 0) * DEG2RAD / 2;
    const s = Math.sin(h), w = Math.cos(h);
    const x = chain.axisDir[i * 3] * s, y = chain.axisDir[i * 3 + 1] * s, z = chain.axisDir[i * 3 + 2] * s;
    const hx = chain.axisHomeRot[i * 4], hy = chain.axisHomeRot[i * 4 + 1];
    const hz = chain.axisHomeRot[i * 4 + 2], hw = chain.axisHomeRot[i * 4 + 3];
    q[0] = hw * x + hx * w + hy * z - hz * y;
    q[1] = hw * y - hx * z + hy * w + hz * x;
    q[2] = hw * z + hx * y - hy * x + hz * w;
    q[3] = hw * w - hx * x - hy * y - hz * z;
    if (isSerialChain(chain) && chain.axisKind[i] === 1) {
      q[0] = hx; q[1] = hy; q[2] = hz; q[3] = hw;
      const value = Number.isFinite(anglesDeg[i]) ? anglesDeg[i] : 0;
      for (let k = 0; k < 3; k++) _prismaticDelta[k] = chain.axisDir[i * 3 + k];
      quatRotate(q, _prismaticDelta, _prismaticDelta);
      for (let k = 0; k < 3; k++) p[k] += _prismaticDelta[k] * value * chain.linearChainUnitsPerMm[i];
    }
    if (i > 0) {
      const prev = out.frames[i - 1];
      quatRotate(prev.quat, p, p);
      for (let k = 0; k < 3; k++) p[k] += prev.pos[k];
      quatMul(prev.quat, q, q);
    }
  }
  const flange = out.frames[count - 1];
  for (let k = 0; k < 3; k++) out.flange.pos[k] = flange.pos[k];
  for (let k = 0; k < 4; k++) out.flange.quat[k] = flange.quat[k];
  quatRotate(flange.quat, chain.tcpLocalOffset, out.tcp.pos);
  for (let k = 0; k < 3; k++) out.tcp.pos[k] += flange.pos[k];
  quatMul(flange.quat, chain.tcpLocalRot, out.tcp.quat);
  if (chain.pieperFlange) {
    const { baseFromChain: base, flangeToOpw: right, toolOffsetUnity } = chain.pieperFlange;
    // Actual A6 -> canonical OPW flange: Fopw = B * Faxis6 * K.
    quatRotate(flange.quat, right.pos, out.tcp.pos);
    for (let k = 0; k < 3; k++) out.tcp.pos[k] += flange.pos[k];
    quatMul(flange.quat, right.quat, out.tcp.quat);
    quatRotate(base.quat, out.tcp.pos, out.tcp.pos);
    for (let k = 0; k < 3; k++) out.tcp.pos[k] += base.pos[k];
    quatMul(base.quat, out.tcp.quat, out.tcp.quat);
    // Invert exactly the Unity flange input convention: ABI inverse, add R(qU)*tool
    // in Unity, then scene mirror inverse. This is not a rigid local TCP frame.
    mirrorPositionRightHandedPieper(out.tcp.pos);
    mirrorQuaternionRightHandedPieper(out.tcp.quat);
    translatePoseLocal(out.tcp.pos, out.tcp.quat, toolOffsetUnity, 1);
    mirrorPositionGltfUnity(out.tcp.pos);
    mirrorQuaternionGltfUnity(out.tcp.quat);
  }
  return out;
}

/** Allocate once for callers evaluating FK in a solve loop. */
export function createChainFkResult(axisCount = 6): ChainFkResult {
  return {
    tcp: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
    flange: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
    frames: Array.from({ length: axisCount }, (_, axis) => ({ axis, pos: [0, 0, 0] as Vec3, quat: [0, 0, 0, 1] as Quat })),
  };
}

/** Length of a vector. */
export function vecLength(v: Vec3): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

/** `a - b`. */
export function vecSub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/** Dot product. */
export function vecDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Cross product. */
export function vecCross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/** `v` scaled to unit length, or `[0,0,0]` when it has none. */
export function vecNormalize(v: Vec3): Vec3 {
  const l = vecLength(v);
  return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 0];
}

/** The part of `v` perpendicular to the unit vector `axis`. */
export function vecRejectFrom(v: Vec3, axis: Vec3): Vec3 {
  const d = vecDot(v, axis);
  return [v[0] - d * axis[0], v[1] - d * axis[1], v[2] - d * axis[2]];
}

/** Angle between two directions in degrees (0..180). */
export function angleBetweenDeg(a: Vec3, b: Vec3): number {
  const na = vecNormalize(a);
  const nb = vecNormalize(b);
  const d = Math.min(1, Math.max(-1, vecDot(na, nb)));
  return Math.acos(d) * RAD2DEG;
}
