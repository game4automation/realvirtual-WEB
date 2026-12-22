// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// tier-boundary 5/7: loaded with the blend controller (the feature body); no private imports.
// component-model 7: every length here is physical mm through the rail frame's chainToMm; rail values are drive mm.

/**
 * rv-ik-path-blend-rail.ts - the geometry of IKPath blending on a robot with an external axis (plan-2397 Phase 6b).
 *
 * The blend controller works in F0 (the robot frame at rail value 0, plan-2397 2.7a), never in the moving
 * `robot.node.matrixWorld`: a target's tool point is the chain FK of its `AxisPos` plus the rail displacement of its
 * `ExternalAxisPos`, a node pose is read with `poseInF0`. Points are reported in a "physical mm frame": the linear
 * image of F0 under the frame's `chainToMm`, so a distance between two points is physical mm also on a scaled rail
 * frame (P6a open item: action sphere and corner distance of a LIN leg in physical mm, not chain mm).
 *
 * The rail is channel 6 of a seven-value axis vector `[J1..J6, E1]`, exactly as on the PLCopen side (decision
 * "Kernel-Schnittstelle Verschleifen mit Schiene"); the robot's six joints stay `getAxisDrives()` (condition a).
 * Everything here allocates only at chain start; {@link RailBlendGeometry.tcpMm} runs in the step and allocates nothing.
 */

import type { Matrix4 } from 'three';
import type { RVDrive } from './rv-drive';
import { DriveDirection } from './rv-coordinate-utils';
import type { RVRobotIK } from './rv-robot-ik';
import type { ExternalAxisFrame, ExternalAxisLink } from './rv-external-axis-types';
import { computeExternalAxisFrame, poseInBaseAt, poseInF0 } from './rv-external-axis-frame';
import { externalAxisLimits } from './rv-external-axis-registry';
import { chainFk, type ChainFkResult, type Vec3 } from './rv-robot-fk';
import type { JointChainParams } from './rv-ik-solver';
import { linSolveStep } from './rv-ik-path';
import { resolveAxisPositions } from './rv-axis-angle-utils';

/** Index of the rail in the seven-value axis vector (PLCopen `EXTERNAL_AXIS_CHANNEL`). */
export const RAIL_CHANNEL = 6;

/** The F0 frame of one chain start, the rail limits and the conversions into the physical mm frame. */
export class RailBlendGeometry {
  private readonly m: ArrayLike<number>;
  private readonly k: Vec3;
  /**
   * True when the chain metric is the physical metric up to one factor (`chainToMm` = s * rotation). The kernel fits
   * a LIN-LIN corner arc in the Euclidean chain metric and does not validate it, so under a non-uniform scale its
   * curve can leave the physical action sphere (P6b review, Codex: diag(0.2, 1, 1), 20 mm sphere, curve at 23.68 mm).
   * Such a corner is refused instead of fitted in a second metric (decision 2026-11-27, logged in plan-2397).
   */
  readonly uniform: boolean;
  private constructor(readonly link: ExternalAxisLink, readonly frame: ExternalAxisFrame,
    readonly lowerMm: number, readonly upperMm: number) {
    this.m = frame.chainToMm.elements; // column-major
    this.k = [frame.direction[0] * frame.unitsPerMm, frame.direction[1] * frame.unitsPerMm, frame.direction[2] * frame.unitsPerMm];
    this.uniform = uniformMetric(this.m);
  }

  /** The geometry of a usable link, or null (no analytic frame: the chain does not blend). */
  static of(link: ExternalAxisLink): RailBlendGeometry | null {
    const frame = computeExternalAxisFrame(link);
    if (!frame) return null;
    const limits = externalAxisLimits(link);
    return new RailBlendGeometry(link, frame, limits ? limits.lowerMm : -Infinity, limits ? limits.upperMm : Infinity);
  }

  /** True for a finite rail value inside the rail limits (the same 1e-9 mm slack as the rail segment driver). */
  within(eMm: number): boolean {
    return Number.isFinite(eMm) && eMm >= this.lowerMm - 1e-9 && eMm <= this.upperMm + 1e-9;
  }

  /** A chain-frame vector or F0 point (chain units) into the physical mm frame. */
  toMm(x: number, y: number, z: number, out: Vec3): Vec3 {
    const e = this.m;
    out[0] = e[0] * x + e[3] * y + e[6] * z; out[1] = e[1] * x + e[4] * y + e[7] * z; out[2] = e[2] * x + e[5] * y + e[8] * z;
    return out;
  }

  /** Tool point in the physical mm frame for six joints and a rail value; allocation-free. */
  tcpMm(chain: JointChainParams, joints: readonly number[], eMm: number, fk: ChainFkResult, out: Vec3): Vec3 {
    const p = chainFk(chain, joints, fk).tcp.pos, k = this.k;
    return this.toMm(p[0] + k[0] * eMm, p[1] + k[1] * eMm, p[2] + k[2] * eMm, out);
  }

  /** Tool point of a seven-value axis vector `[J1..J6, E1]` (allocates the joint slice: chain start only). */
  axesMm(chain: JointChainParams, axes: readonly number[], fk: ChainFkResult): Vec3 {
    return this.tcpMm(chain, axes.slice(0, RAIL_CHANNEL), axes[RAIL_CHANNEL], fk, [0, 0, 0]);
  }

  /** A node's world pose as an F0 point in the physical mm frame. */
  nodeMm(matrixWorld: Matrix4): Vec3 {
    const pos: [number, number, number] = [0, 0, 0], quat: [number, number, number, number] = [0, 0, 0, 1];
    poseInF0(this.frame, matrixWorld, pos, quat);
    return this.toMm(pos[0], pos[1], pos[2], [0, 0, 0]);
  }

  /**
   * The continuous LIN solution of a rail leg (the mixed-corner configuration check): the tool runs the straight F0
   * line from `fromWorld` to `toWorld` (Slerp orientation) while the rail runs linearly from `e0` to `e1` on the same
   * parameter, as in the rail segment driver (2.7a E); each step is solved in the base at its rail value. Steps of at
   * most 10 physical mm of the tool line and of its motion relative to the base, and 2 degrees of rotation. Null when
   * a step is unreachable, outside the joint limits or jumps (the corner stops).
   */
  continueLin(robot: RVRobotIK, fromWorld: Matrix4, toWorld: Matrix4, e0: number, e1: number, seed: number[],
    drives: readonly RVDrive[], matches: (a: readonly number[], b: readonly number[]) => boolean): number[] | null {
    const a: [number, number, number] = [0, 0, 0], b: [number, number, number] = [0, 0, 0];
    const qa: [number, number, number, number] = [0, 0, 0, 1], qb: typeof qa = [0, 0, 0, 1];
    poseInF0(this.frame, fromWorld, a, qa);
    poseInF0(this.frame, toWorld, b, qb);
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], de = e1 - e0, k = this.k, v: Vec3 = [0, 0, 0];
    const toolMm = Math.hypot(...this.toMm(d[0], d[1], d[2], v));
    const relativeMm = Math.hypot(...this.toMm(d[0] - k[0] * de, d[1] - k[1] * de, d[2] - k[2] * de, v));
    const dot = Math.min(1, Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]));
    const angleDeg = 2 * Math.acos(dot) * 180 / Math.PI;
    const steps = Math.max(1, Math.ceil(toolMm / 10), Math.ceil(relativeMm / 10), Math.ceil(angleDeg / 2));
    if (!Number.isFinite(steps) || steps > 2000) return null;
    let current = seed;
    const warm = new Float64Array(drives.length), opts = {};
    const pos: Vec3 = [0, 0, 0], f0: Vec3 = [0, 0, 0], q: [number, number, number, number] = [0, 0, 0, 1];
    for (let step = 0; step <= steps; step++) {
      const u = step / steps;
      for (let i = 0; i < 3; i++) f0[i] = a[i] + (b[i] - a[i]) * u;
      poseInBaseAt(this.frame, e0 + de * u, f0, pos);
      slerp(qa, qb, u, q);
      const raw = linSolveStep(robot, pos, q, current, warm, opts);
      const next = raw ? resolveAxisPositions(raw, drives, [], current) : null;
      if (!next || !matches(next, current)) return null;
      current = next;
    }
    return current;
  }
}

/** Shortest-path Slerp of two quaternions `[x, y, z, w]` (the convention of `LinearSegment` and the rail driver). */
function slerp(a: readonly number[], b: readonly number[], u: number, out: [number, number, number, number]): void {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = 1;
  if (dot < 0) { dot = -dot; s = -1; }
  let wa = 1 - u, wb = u * s;
  if (dot < 1 - 1e-12) {
    const theta = Math.acos(dot), sin = Math.sin(theta);
    wa = Math.sin((1 - u) * theta) / sin; wb = s * Math.sin(u * theta) / sin;
  }
  let n = 0;
  for (let i = 0; i < 4; i++) { out[i] = wa * a[i] + wb * b[i]; n += out[i] * out[i]; }
  n = Math.sqrt(n);
  for (let i = 0; i < 4; i++) out[i] /= n;
}

/**
 * PTP norm percentages of a rail leg `start -> end` (seven values) for the provider's rail kernel. That kernel runs a
 * rail PTP over a dimensionless parameter u whose limits are min_i (nominal_i / |delta_i|): nominal_i is the largest
 * finite joint value for a joint (the kernel's joint dynamics) and the rail drive's own value for the rail. The leg
 * shall instead respect every channel's OWN drive value (and SpeedToTarget), so each percentage is
 * 100 * min_i(own_i / |delta_i|) / min_i(nominal_i / |delta_i|) * min(speed, 1), capped at 100 (`clamped` above).
 * The arithmetic compares ratios within each channel, never degrees with mm (component-model 7). Null for a
 * non-finite or non-positive drive value or speed: the leg cannot be certified (invalid limits).
 */
export function ptpBlendPercentRail(start: readonly number[], end: readonly number[],
  joints: readonly Pick<RVDrive, 'TargetSpeed' | 'Acceleration' | 'Jerk'>[], rail: Pick<RVDrive, 'TargetSpeed' | 'Acceleration' | 'Jerk'>,
  speed: number): { percent: { velocity: number; acceleration: number; deceleration: number; jerk: number }; clamped: boolean; stationary: boolean } | null {
  const n = joints.length + 1;
  if (!Number.isFinite(speed) || speed <= 0 || start.length !== n || end.length !== n
    || !start.every(Number.isFinite) || !end.every(Number.isFinite)) return null;
  const delta = end.map((v, i) => Math.abs(v - start[i])), stationary = delta.every(v => v === 0);
  const percent = { velocity: 100, acceleration: 100, deceleration: 100, jerk: 100 };
  let clamped = speed > 1;
  for (const [channel, field] of [['velocity', 'TargetSpeed'], ['acceleration', 'Acceleration'],
    ['deceleration', 'Acceleration'], ['jerk', 'Jerk']] as const) {
    const values = [...joints.map(d => d[field]), rail[field]];
    if (values.some(v => !Number.isFinite(v) || v <= 0)) return null;
    if (stationary) continue;
    const nominal = Math.max(...values.slice(0, n - 1));
    let own = Infinity, kernel = Infinity;
    for (let i = 0; i < n; i++) if (delta[i] > 0) {
      own = Math.min(own, values[i] / delta[i]);
      kernel = Math.min(kernel, (i < n - 1 ? nominal : values[i]) / delta[i]);
    }
    const value = 100 * own / kernel * Math.min(speed, 1);
    if (!Number.isFinite(value) || value <= 0) return null;
    clamped ||= value > 100;
    percent[channel] = Math.min(100, value);
  }
  return { percent, clamped, stationary };
}

/** Relative tolerance of {@link uniformMetric}: far above float noise of a composed uniform scale, far below a visible anisotropy. */
export const RAIL_UNIFORM_SCALE_TOLERANCE = 1e-6;

/**
 * True when a column-major 3x3 linear map is a uniform scale times a rotation: equal column lengths and orthogonal
 * columns within {@link RAIL_UNIFORM_SCALE_TOLERANCE} (a shear is non-uniform too). Shared with the provider's guard.
 */
export function uniformMetric(m: ArrayLike<number>): boolean {
  const n0 = Math.hypot(m[0], m[1], m[2]), n1 = Math.hypot(m[3], m[4], m[5]), n2 = Math.hypot(m[6], m[7], m[8]);
  if (!(n0 > 0) || !(n1 > 0) || !(n2 > 0) || !Number.isFinite(n0 + n1 + n2)) return false;
  const t = RAIL_UNIFORM_SCALE_TOLERANCE;
  const dot = (a: number, b: number) => Math.abs(m[a] * m[b] + m[a + 1] * m[b + 1] + m[a + 2] * m[b + 2]);
  return Math.abs(n1 - n0) <= t * n0 && Math.abs(n2 - n0) <= t * n0
    && dot(0, 3) <= t * n0 * n1 && dot(0, 6) <= t * n0 * n2 && dot(3, 6) <= t * n1 * n2;
}

/** Values per drive in {@link RailBlendConfig}: every drive field the chain's kernel copied at its start. */
const DRIVE_FIELDS = 11;
const DRIVE_DIRECTIONS = Object.values(DriveDirection);

/**
 * The configuration a rail blend chain was planned with, and the allocation-free check before every step (P6b review
 * #2). The kernel and the provider copy limits and dynamics at the chain start, so a later edit (a smaller
 * `UpperLimit`, a lower `TargetSpeed`, also under `positionOverwrite`) would be ignored; like the rail segment driver
 * (`configChanged`, 2.7a), the chain is cancelled by name instead. Unlike the driver's signature this one reads the raw
 * `Acceleration` and `Jerk` whatever `UseAcceleration` says, because the blend kernel reads them so.
 */
export class RailBlendConfig {
  private readonly planned: Float64Array;
  private readonly current: Float64Array;
  constructor(private readonly drives: readonly RVDrive[]) {
    // The window owns its copied target inputs. Only live drive changes invalidate its motion.
    const length = DRIVE_FIELDS * drives.length;
    this.planned = new Float64Array(length); this.current = new Float64Array(length);
    this.fill(this.planned);
  }
  /** True when an own, effective quantity changed since the chain start (NaN equals NaN). */
  changed(): boolean {
    this.fill(this.current);
    for (let i = 0; i < this.current.length; i++) {
      const a = this.current[i], b = this.planned[i];
      if (a !== b && !(Number.isNaN(a) && Number.isNaN(b))) return true;
    }
    return false;
  }
  private fill(out: Float64Array): void {
    let at = 0;
    for (let i = 0; i < this.drives.length; i++) {
      const d = this.drives[i];
      out[at++] = d.UseLimits ? 1 : 0; out[at++] = d.LowerLimit; out[at++] = d.UpperLimit; out[at++] = d.TargetSpeed;
      out[at++] = d.UseAcceleration ? 1 : 0; out[at++] = d.Acceleration; out[at++] = d.SmoothAcceleration ? 1 : 0;
      out[at++] = d.Jerk; out[at++] = DRIVE_DIRECTIONS.indexOf(d.Direction); out[at++] = d.ReverseDirection ? 1 : 0; out[at++] = d.Offset;
    }
  }
}
