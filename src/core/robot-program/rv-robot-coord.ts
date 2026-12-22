// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-coord.ts — the whole mathematics of the robot program export
 * (plan-773 Phase 4, F15). Port of `RobotCoordConverter.cs`, 95 lines.
 *
 * The closed-form ZYX conversion needs a separate branch near either pole.
 *
 * ## Input frames and the common export boundary
 *
 * Program poses enter as relative glTF transforms: right-handed, Y-up, metres.
 * Plan-2408 Option A maps every frame, tool and target through gltfPoseToExport:
 * t' = MM_TO_METERS M t and R' = M R M, M = diag(-1,-1,1). This preserves
 * composition, including tilted tools and targets, while scaling lengths once.
 *
 * rv-ik-path-to-program.ts asks targetPoseInBase(..., 'chain') for this glTF
 * input regardless of the solver's frame. Solving can still require Unity's
 * left-handed frame; that routing belongs to the shared solver helpers and
 * must not change the export pose basis.
 *
 * ## Two arithmetic traps that C# and JavaScript do not share
 *
 * 1. **`Mathf.RoundToInt` rounds half to EVEN**, JavaScript's `Math.round`
 *    rounds half UP. Use {@link roundToIntUnity} for Unity rounding.
 *    Web deliberately counts FANUC half turns away from zero (plan-2842 D9).
 * 2. **C# does this in `float`, here it is `double`.** The difference is far
 *    below the 0.1° the parity test asserts, but it is the reason the port is
 *    pinned by vectors and not by bit equality.
 *
 * The model tests share Unity's regular Euler and configuration vectors.
 * At the ZYX poles Web deliberately preserves the rotation with C = 0
 * (plan-2842 D11, round-trip grid in robot-program-coord.node.test.ts).
 */

import { MM_TO_METERS } from '../engine/rv-constants';

import { isRobotMoveInstruction, type RobotConfigFlags, type RobotInstruction, type RobotProgram,
  type RobotToolPose } from './rv-robot-program';

/** A frame, tool or target in the common export basis. */
export interface RobotExportPose {
  PositionMm: Vec3;
  RotationQuat: Quat;
}

/** Compose poses already in the export basis (mm); E is not applied again. */
export function composeRobotExportPoses(a: RobotToolPose, b: RobotToolPose): RobotToolPose {
  const [x, y, z, w] = a.RotationQuat;
  const [vx, vy, vz] = b.PositionMm;
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  const [bx, by, bz, bw] = b.RotationQuat;
  return {
    PositionMm: [a.PositionMm[0] + vx + w * tx + y * tz - z * ty,
      a.PositionMm[1] + vy + w * ty + z * tx - x * tz,
      a.PositionMm[2] + vz + w * tz + x * ty - y * tx],
    RotationQuat: [w * bx + x * bw + y * bz - z * by,
      w * by - x * bz + y * bw + z * bx, w * bz + x * by - y * bx + z * bw,
      w * bw - x * bx - y * by - z * bz],
  };
}

/** SEW has no frame primitive. Bake every named local pose, including subroutines. */
export function robotProgramInBase(prog: RobotProgram, onGimbal?: (frameName: string) => void): RobotProgram {
  if (!prog.Frames?.length) return prog;
  const warned = new Set<string>();
  const bake = (m: RobotInstruction): RobotInstruction => {
    if (!isRobotMoveInstruction(m) || m.FrameName === undefined) return m;
    const frame = prog.Frames!.find(f => f.Name === m.FrameName);
    if (!frame) throw new Error(`Unresolved robot frame "${m.FrameName}"; run the common gate before formatting.`);
    const pose = composeRobotExportPoses(frame, m);
    const { euler, gimbalLock } = quaternionToEulerZYX(pose.RotationQuat);
    if (onGimbal && gimbalLock && !warned.has(frame.Name)) {
      warned.add(frame.Name);
      onGimbal(frame.Name);
    }
    return { ...m, ...pose, FrameName: undefined, EulerZYXDeg: euler };
  };
  return { ...prog, Frames: undefined, Instructions: prog.Instructions.map(bake),
    Subprograms: prog.Subprograms?.map(s => ({ ...s, Instructions: s.Instructions.map(bake) })) };
}

/**
 * Common E(T), from a relative glTF pose (metres, right-handed, xyzw) to the
 * export basis: t' = 1000 M t, R' = M R M, M = diag(-1,-1,1).
 * This same mapping applies to a base-relative frame, a flange-relative tool
 * and a frame-relative target, so E(F P) = E(F) E(P).
 */
export function gltfPoseToExport(positionM: Readonly<Vec3>, q: Readonly<Quat>): RobotExportPose {
  return {
    PositionMm: [-positionM[0] * MM_TO_METERS, -positionM[1] * MM_TO_METERS, positionM[2] * MM_TO_METERS],
    RotationQuat: [-q[0], -q[1], q[2], q[3]],
  };
}

/** A position or direction, `[x, y, z]`. */
export type Vec3 = [number, number, number];
/** A quaternion in Unity/Three component order, `[x, y, z, w]`. */
export type Quat = [number, number, number, number];

const RAD2DEG = 180 / Math.PI;

/**
 * `Mathf.RoundToInt` — round half to EVEN, which is what `System.Math.Round`
 * does by default and what JavaScript's `Math.round` does not. See trap 1 in
 * the module header.
 */
export function roundToIntUnity(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  // Exactly halfway: take whichever neighbour is even.
  return floor % 2 === 0 ? floor : floor + 1;
}

/** What {@link quaternionToEulerZYX} answers. */
export interface EulerZYXResult {
  /** `[C, B, A]` = `[W, P, R]` in degrees — the component order Unity returns. */
  euler: Vec3;
  /** True when |B| > 89°, where A and C become coupled / undefined. */
  gimbalLock: boolean;
}

/**
 * Intrinsic ZYX Euler from a quaternion `q = (x, y, z, w)`, in DEGREES.
 * Identical mathematics for KUKA A/B/C and Fanuc R/P/W.
 *
 * ```
 *   A (=R, Z) = atan2( 2(wz + xy), 1 - 2(y^2 + z^2) )
 *   B (=P, Y) = atan2(-r20, hypot(r00, r10))
 *   C (=W, X) = atan2( 2(wx + yz), 1 - 2(x^2 + y^2) )
 * ```
 */
export function quaternionToEulerZYX(q: Readonly<Quat>): EulerZYXResult {
  const scale = Math.max(...q.map(Math.abs));
  if (!Number.isFinite(scale) || scale === 0) throw new Error('Expected a finite nonzero quaternion.');
  // Scale first so even extreme finite inputs can be normalized.
  const scaled = q.map(v => v / scale);
  const norm = Math.hypot(...scaled);
  const [x, y, z, w] = scaled.map(v => v / norm);
  const r00 = 1 - 2 * (y * y + z * z), r10 = 2 * (w * z + x * y);
  const r20 = 2 * (x * z - w * y);
  const cosB = Math.hypot(r00, r10);
  // Same C = 0 convention as rv-robot-pose-convention. Snap B too, so the
  // rotation error stays below 1e-5 degrees across the 1e-7 threshold.
  if (cosB < 1e-7) {
    const r01 = 2 * (x * y - w * z), r11 = 1 - 2 * (x * x + z * z);
    return { euler: [0, Math.sign(-r20) * 90, Math.atan2(-r01, r11) * RAD2DEG], gimbalLock: true };
  }
  const a = Math.atan2(r10, r00) * RAD2DEG;
  const b = Math.atan2(-r20, cosB) * RAD2DEG;
  const c = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)) * RAD2DEG;

  // |B|>89deg -> A/C undefined; the caller raises a warning + a comment.
  return { euler: [c, b, a], gimbalLock: Math.abs(b) > 89 };
}

/**
 * Right-handed quaternion -> rotation vector (axis-angle), components in
 * RADIANS. Magnitude = angle, direction = axis. Wandelbots NOVA poses (rx,ry,rz).
 */
export function quaternionToRotationVector(q: Readonly<Quat>): Vec3 {
  let [x, y, z, w] = q;
  if (w < 0) { w = -w; x = -x; y = -y; z = -z; } // shortest rotation, angle in [0, pi]
  const s = Math.sqrt(x * x + y * y + z * z);
  if (s < 1e-6) return [0, 0, 0]; // identity rotation
  const angle = 2 * Math.atan2(s, w);
  const k = angle / s;
  return [x * k, y * k, z * k];
}

/** ABB-style per-axis configuration number: `cf = floor(axisDeg / 90)`. */
export function abbConfNumber(axisDeg: number): number {
  return Math.floor(axisDeg / 90);
}

/** FANUC B-83284EN §4.3.2. At ±180° the first signed turn starts. */
export function fanucTurn(axisDeg: number): number {
  const magnitude = Math.abs(axisDeg);
  // Adding 180 first can round a value just below a half turn up to the boundary.
  const turns = Math.floor(magnitude / 360) + (magnitude % 360 >= 180 ? 1 : 0);
  return turns === 0 ? 0 : Math.sign(axisDeg) * turns;
}

/** KUKA Turn bitfield: bit i set if `jointDeg[i] < 0`. */
export function kukaTurnBits(jointDeg: readonly number[]): number {
  let t = 0;
  for (let i = 0; i < 6 && i < jointDeg.length; i++) {
    if (jointDeg[i] < 0) t |= (1 << i);
  }
  return t;
}

/** Fills the vendor-neutral configuration flags from joint angles, in place. */
export function fillConfigFlags(joints: readonly number[], cfg: RobotConfigFlags): void {
  for (let i = 0; i < 6 && i < joints.length; i++) {
    cfg.AbbConf[i] = abbConfNumber(joints[i]);   // ABB cf1/cf4/cf6 (floor/90)
    cfg.FanucTurns[i] = fanucTurn(joints[i]);
  }

  // Fanuc-style flip/elbow heuristics (each vendor reinterprets as needed).
  cfg.Flip = (joints.length > 4 && joints[4] >= 0) ? 0 : 1;  // J5>=0 -> N(0) else F(1)
  cfg.Lower = (joints.length > 2 && joints[2] >= 0) ? 0 : 1; // J3>=0 -> U(0) else D(1)
  cfg.Rear = 0; // needs arm geometry; default front

  cfg.KukaTurn = kukaTurnBits(joints);
  cfg.KukaStatus = 2; // model-dependent -> configurable default
  if (joints.length > 4 && joints[4] < 0) cfg.KukaStatus |= 4; // A5<0 -> set bit2
}
