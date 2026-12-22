// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Runtime mapping from a measured joint chain to the public OPW forward model.
 * No inverse kinematics or serialized RobotIK fields live here (plan-2305).
 * Lengths use the existing JointChainParams/solver convention: meters.
 */
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { JointChainParams, OpwParams } from './rv-ik-solver';
import { chainFk, translatePoseLocal, type Quat, type RobotPose, type Vec3 } from './rv-robot-fk';
import { chainGeometry } from './rv-robot-chain';
import {
  mirrorPositionGltfUnity, mirrorQuaternionGltfUnity, mirrorPositionRightHandedPieper, mirrorQuaternionRightHandedPieper,
} from './rv-coordinate-utils';

export type TcpOrientationSource = 'Flange' | 'TcpNode';

/** Unity flange target -> tool-free core input, BEFORE the core's RH conversion.
 * pU = mirrorX(pChain), qU = mirrorX(qChain), pFlangeU = pU - R(qU)*tool.
 * Preserve this order: the core subtracts the tool in Unity, not in OPW/A6.
 * The measured angle mapping incorporates ElbowInUnityX's joint-3 home offset.
 */
export function unityFlangePoseToPieperInput(
  posChain: ArrayLike<number>, quatChain: ArrayLike<number>, toolOffsetUnity: Vec3,
  outPos: Vec3, outQuat: Quat,
): void {
  for (let i = 0; i < 3; i++) outPos[i] = posChain[i];
  for (let i = 0; i < 4; i++) outQuat[i] = quatChain[i];
  mirrorPositionGltfUnity(outPos);
  mirrorQuaternionGltfUnity(outQuat);
  translatePoseLocal(outPos, outQuat, toolOffsetUnity, -1);
}

/** Attach the inverse Unity flange convention to the measured physical chain.
 * With a verified adapter, K = TtcpLocal * C and Fopw = B * Faxis6 * K.
 * Scene mirror followed by the core ABI acts differently on position and
 * orientation; it cannot be encoded by one constant TCP rotation for all poses.
 * chainFk therefore inverts those named boundary conversions after physical FK.
 * The fallback calibrates B/K at home against stored OPW FK; every solution
 * still has to pass the physical chain guard, including a rejected adapter.
 */
export function unityFlangeChain(
  chain: JointChainParams, toolOffsetUnity: Vec3, adapter: OpwAdapter | null,
  stored: OpwParams | null, physicalHomeDeg: readonly number[],
): JointChainParams | null {
  const base = new Matrix4(), right = new Matrix4();
  const p = new Vector3(), q = new Quaternion(), scale = new Vector3(1, 1, 1);
  if (adapter) {
    base.copy(adapter.baseFromChain);
    right.compose(p.fromArray(chain.tcpLocalOffset), q.fromArray(chain.tcpLocalRot), scale)
      .multiply(adapter.tcpToOpwFlange);
  } else {
    if (!stored) return null;
    // Combined position mirror: chain -> Unity (X) -> OPW RH (Y).
    base.makeRotationZ(Math.PI);
    const flangeHome = chainFk(chain, [0, 0, 0, 0, 0, 0]).flange;
    right.compose(p.fromArray(flangeHome.pos), q.fromArray(flangeHome.quat), scale).premultiply(base).invert();
    const theta = physicalHomeDeg.map((v, i) => v * DEG2RAD + (i === 2 && stored.elbowInUnityX ? Math.PI / 2 : 0));
    const canonicalHome = opwForward(stored, theta);
    right.multiply(new Matrix4().compose(p.fromArray(canonicalHome.pos), q.fromArray(canonicalHome.quat), scale));
  }
  const poseOf = (matrix: Matrix4): RobotPose => {
    matrix.decompose(p, q, scale);
    return { pos: p.toArray() as Vec3, quat: q.toArray() as Quat };
  };
  return { ...chain, pieperFlange: {
    baseFromChain: poseOf(base), flangeToOpw: poseOf(right), toolOffsetUnity: [...toolOffsetUnity],
  } };
}

export interface OpwGeometryParams {
  a1: number; a2: number; b: number;
  c1: number; c2: number; c3: number; c4: number;
}

/** Measured, runtime-only mapping; drive_i = sign[i] * theta_i(deg) + offsetDeg[i]. */
export interface OpwAdapter {
  /** Rigid transform from chain coordinates to canonical right-handed OPW (+Z base). */
  baseFromChain: Matrix4;
  /** The measured transform already accounts for the tool and elbow convention. */
  params: OpwParams;
  sign: Int8Array;
  offsetDeg: Float64Array;
  /** C in Topw = baseFromChain * TchainTcp * C, including the tool correction. */
  tcpToOpwFlange: Matrix4;
  verifiedMaxErrMm: number;
  verifiedMaxErrDeg: number;
}

export interface OpwAdapterRejection {
  rejected: string;
  measuredMaxErrMm?: number;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const GEOMETRY_EPS = 1e-8;
// Allow export rounding here; the full-chain probe below is the acceptance gate.
const AXIS_TOLERANCE = 1e-5;
const WRIST_TOLERANCE_M = 1e-5;

/**
 * Public paper FK (Brandstoetter et al., ARW 2014), radians -> flange pose.
 * Canonical frame: right-handed, base axis +Z; no drive signs/home offsets.
 * R0e = Rz(t1) Ry(t2+t3) Rz(t4) Ry(t5) Rz(t6).
 * At theta=0: flange = (a1+a2, b, c1+c2+c3+c4), rotation = identity.
 * Supplying out reuses both tuples and performs no allocations.
 */
export function opwForward(
  params: OpwGeometryParams, thetaRad: ArrayLike<number>,
  out: RobotPose = { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
): RobotPose {
  const t1 = thetaRad[0], t2 = thetaRad[1], t23 = t2 + thetaRad[2];
  const psi3 = Math.atan2(params.a2, params.c3);
  const k = Math.hypot(params.a2, params.c3);
  const cx1 = params.c2 * Math.sin(t2) + k * Math.sin(t23 + psi3) + params.a1;
  const cz1 = params.c1 + params.c2 * Math.cos(t2) + k * Math.cos(t23 + psi3);
  const s1 = Math.sin(t1 / 2), c1 = Math.cos(t1 / 2);
  const s23 = Math.sin(t23 / 2), c23 = Math.cos(t23 / 2);
  const s4 = Math.sin(thetaRad[3] / 2), c4 = Math.cos(thetaRad[3] / 2);
  const s5 = Math.sin(thetaRad[4] / 2), c5 = Math.cos(thetaRad[4] / 2);
  const s6 = Math.sin(thetaRad[5] / 2), c6 = Math.cos(thetaRad[5] / 2);
  // Hamilton products, scalar temporaries so the optional-out path stays allocation-free.
  const x0 = -s1 * s23, y0 = c1 * s23, z0 = s1 * c23, w0 = c1 * c23;
  const x1 = x0 * c4 + y0 * s4, y1 = y0 * c4 - x0 * s4;
  const z1 = z0 * c4 + w0 * s4, w1 = w0 * c4 - z0 * s4;
  const x2 = x1 * c5 - z1 * s5, y2 = y1 * c5 + w1 * s5;
  const z2 = z1 * c5 + x1 * s5, w2 = w1 * c5 - y1 * s5;
  const x = x2 * c6 + y2 * s6, y = y2 * c6 - x2 * s6;
  const z = z2 * c6 + w2 * s6, w = w2 * c6 - z2 * s6;
  out.quat[0] = x; out.quat[1] = y; out.quat[2] = z; out.quat[3] = w;
  out.pos[0] = Math.cos(t1) * cx1 - Math.sin(t1) * params.b + params.c4 * 2 * (x * z + y * w);
  out.pos[1] = Math.sin(t1) * cx1 + Math.cos(t1) * params.b + params.c4 * 2 * (y * z - x * w);
  out.pos[2] = cz1 + params.c4 * (1 - 2 * (x * x + y * y));
  return out;
}

/** Halton coordinate, index starts at 1 (no all-zero endpoint). */
function halton(index: number, base: number): number {
  let value = 0, factor = 1;
  while (index > 0) {
    factor /= base;
    value += factor * (index % base);
    index = Math.floor(index / base);
  }
  return value;
}

/** Reject malformed input before chainFk's missing-angle fallback can mask it. */
function invalidChain(chain: JointChainParams): string | undefined {
  const arrays = [chain.axisHomePos, chain.axisHomeRot, chain.axisDir,
    chain.tcpLocalOffset, chain.tcpLocalRot];
  const lengths = [18, 24, 18, 3, 4];
  for (let i = 0; i < arrays.length; i++) {
    if (arrays[i].length !== lengths[i] || !Array.from(arrays[i]).every(Number.isFinite)) {
      return 'Expected six finite joint home transforms, unit directions and a finite TCP pose';
    }
  }
  for (let i = 0; i < 6; i++) {
    if (Math.abs(Math.hypot(...chain.axisDir.subarray(i * 3, i * 3 + 3)) - 1) > 1e-6
        || Math.abs(Math.hypot(...chain.axisHomeRot.subarray(i * 4, i * 4 + 4)) - 1) > 1e-6) {
      return 'Joint home quaternions and directions must be unit length';
    }
  }
  if (Math.abs(Math.hypot(...chain.tcpLocalRot) - 1) > 1e-6) return 'TCP quaternion must be unit length';
  if (chain.jointLimits) {
    const { lower, upper } = chain.jointLimits;
    if (lower.length !== 6 || upper.length !== 6) return 'Expected six joint limit pairs';
    for (let i = 0; i < 6; i++) {
      if (Number.isNaN(lower[i]) || Number.isNaN(upper[i]) || lower[i] > upper[i]
          || lower[i] === Infinity || upper[i] === -Infinity) return 'Invalid joint limit interval';
    }
  }
  return undefined;
}

/**
 * Derive a rigid OPW mapping from a chain captured at drive value zero.
 * Directions already include directionToGltfAxis and ReverseDirection; no
 * second direction table or serialization conversion is introduced here.
 * Returns a fresh measurement: caching/invalidation belongs to the caller.
 *
 * Home construction uses geometric projections, not an inverse solver:
 * t1 aligns the shoulder plane; t2 points along A2->A3; t2+t3 points
 * along the forearm line. t4 aligns A5, t5 aligns A6, and t6=0 fixes the
 * otherwise arbitrary flange roll. C absorbs that roll and the whole TCP pose.
 * All 64 probe poses must pass both FK tolerances before this is usable.
 * physicalHomeDeg optionally preserves the authored Unity zero frame while
 * retaining command-value angles and verification on the offset-bearing chain.
 */
export function deriveOpwAdapter(chain: JointChainParams, physicalHomeDeg?: readonly number[]): OpwAdapter | OpwAdapterRejection {
  const invalid = invalidChain(chain);
  if (invalid) return { rejected: invalid };
  if (physicalHomeDeg) {
    if (physicalHomeDeg.length !== 6 || !physicalHomeDeg.every(Number.isFinite)) return { rejected: 'Expected six finite Drive offsets' };
    if (physicalHomeDeg.some(v => v !== 0)) {
      // Flange preserves Unity's authored OPW base and terminal roll. Measuring
      // at command zero would absorb A1/A6 Offset into B/C and change that
      // interpretation. Undo only these known home rotations, then shift the
      // measured angle mapping back to command values and verify the real chain.
      const homeRot = new Float64Array(chain.axisHomeRot), q = new Quaternion(), rotation = new Quaternion(), dir = new Vector3();
      for (let i = 0; i < 6; i++) {
        q.fromArray(homeRot, i * 4).multiply(rotation.setFromAxisAngle(dir.fromArray(chain.axisDir, i * 3), -physicalHomeDeg[i] * DEG2RAD));
        q.toArray(homeRot, i * 4);
      }
      const result = deriveOpwAdapter({ ...chain, axisHomeRot: homeRot });
      if ('rejected' in result) return result;
      for (let i = 0; i < 6; i++) result.offsetDeg[i] -= physicalHomeDeg[i];
      return verifyOpwAdapter(chain, result);
    }
  }
  const geom = chainGeometry(chain);
  const p = geom.origins.map(v => new Vector3(...v));
  const d = geom.directions.map(v => new Vector3(...v));
  const wrist = new Vector3(...geom.wrist);
  if (Math.abs(d[0].dot(d[1])) > AXIS_TOLERANCE
      || new Vector3().crossVectors(d[1], d[2]).length() > AXIS_TOLERANCE) {
    return { rejected: 'OPW requires A1 perpendicular to A2 and A2 parallel to A3' };
  }
  if (Math.abs(d[1].dot(d[3])) > AXIS_TOLERANCE
      || Math.abs(d[3].dot(d[4])) > AXIS_TOLERANCE
      || Math.abs(d[4].dot(d[5])) > AXIS_TOLERANCE
      || geom.wristLineGapM > WRIST_TOLERANCE_M || geom.wristToAxis6M > WRIST_TOLERANCE_M) {
    return { rejected: 'OPW requires an orthogonal spherical wrist and A4 perpendicular to A2' };
  }

  // Basis origin is the point on the A1 line at A1's authored base height.
  const v12 = new Vector3().subVectors(p[1], p[0]);
  const z0 = d[0].clone();
  if (v12.dot(z0) < 0) z0.negate();
  const x0 = new Vector3().subVectors(wrist, p[0]);
  x0.addScaledVector(z0, -x0.dot(z0));
  if (x0.length() < GEOMETRY_EPS) {
    x0.copy(d[3]).addScaledVector(z0, -d[3].dot(z0));
  }
  if (x0.length() < GEOMETRY_EPS) x0.crossVectors(d[1], z0);
  x0.normalize();
  const y0 = new Vector3().crossVectors(z0, x0).normalize();
  const baseFromChain = new Matrix4().makeBasis(x0, y0, z0).setPosition(p[0]).invert();

  // Orient the arm-plane normal independently of the drive's rotation sense.
  const yArm = d[1].clone();
  const side = yArm.dot(y0);
  if (side < -GEOMETRY_EPS || (Math.abs(side) <= GEOMETRY_EPS && yArm.dot(x0) < 0)) yArm.negate();
  const xArm = new Vector3().crossVectors(yArm, z0).normalize();
  const upper = new Vector3().subVectors(p[2], p[1]);
  upper.addScaledVector(yArm, -upper.dot(yArm));
  const c2 = upper.length();
  if (c2 < GEOMETRY_EPS) return { rejected: 'Degenerate OPW upper arm' };

  // The forearm line is oriented toward its wrist, not by ReverseDirection.
  const zFore = d[3].clone();
  let forward = new Vector3().subVectors(wrist, p[3]).dot(zFore);
  if (Math.abs(forward) < GEOMETRY_EPS) forward = new Vector3().subVectors(wrist, p[2]).dot(zFore);
  if (Math.abs(forward) < GEOMETRY_EPS) forward = zFore.dot(xArm);
  if (Math.abs(forward) < GEOMETRY_EPS) forward = zFore.dot(z0);
  if (forward < 0) zFore.negate();
  // Positive elbow offset is along yArm x zFore; an offset toward the base
  // vertical at the horizontal-forearm home therefore measures negative a2.
  const xFore = new Vector3().crossVectors(yArm, zFore).normalize();
  const elbowToWrist = new Vector3().subVectors(wrist, p[2]);
  const y5 = d[4].clone();
  const bendSide = y5.dot(yArm);
  if (bendSide < -GEOMETRY_EPS || (Math.abs(bendSide) <= GEOMETRY_EPS && y5.dot(xFore) < 0)) y5.negate();
  const x5 = new Vector3().crossVectors(y5, zFore).normalize();
  const z6 = d[5].clone();
  const wristToFlange = new Vector3().subVectors(p[5], wrist);
  const flangeSide = wristToFlange.dot(z6);
  if (flangeSide < -GEOMETRY_EPS || (Math.abs(flangeSide) <= GEOMETRY_EPS && z6.dot(zFore) < 0)) z6.negate();

  const params: OpwParams = {
    toolOffset: [0, 0, 0], elbowInUnityX: false,
    a1: v12.dot(xArm), a2: elbowToWrist.dot(xFore),
    b: new Vector3().subVectors(wrist, p[0]).dot(yArm),
    c1: v12.dot(z0), c2, c3: elbowToWrist.dot(zFore), c4: wristToFlange.dot(z6),
  };
  const t2 = Math.atan2(upper.dot(xArm), upper.dot(z0));
  const home = new Float64Array([
    Math.atan2(xArm.dot(y0), xArm.dot(x0)), t2,
    Math.atan2(zFore.dot(xArm), zFore.dot(z0)) - t2,
    Math.atan2(-y5.dot(xFore), y5.dot(yArm)),
    Math.atan2(z6.dot(x5), z6.dot(zFore)), 0,
  ]);
  const axes = [z0, yArm, yArm, zFore, y5, z6];
  const sign = new Int8Array(6);
  const offsetDeg = new Float64Array(6);
  for (let i = 0; i < 6; i++) {
    sign[i] = d[i].dot(axes[i]) < 0 ? -1 : 1;
    offsetDeg[i] = -sign[i] * home[i] * RAD2DEG;
  }

  const homeTcp = chainFk(chain, [0, 0, 0, 0, 0, 0]).tcp;
  const opwPose = opwForward(params, home);
  const scale = new Vector3(1, 1, 1), pos = new Vector3(), quat = new Quaternion();
  const chainMatrix = new Matrix4().compose(pos.fromArray(homeTcp.pos), quat.fromArray(homeTcp.quat), scale);
  const opwMatrix = new Matrix4().compose(new Vector3(...opwPose.pos), new Quaternion(...opwPose.quat), scale);
  // Full SE(3) right correction, including tool translation and arbitrary roll.
  const tcpToOpwFlange = new Matrix4().multiplyMatrices(baseFromChain, chainMatrix).invert().multiply(opwMatrix);
  const adapter: OpwAdapter = {
    baseFromChain, params, sign, offsetDeg, tcpToOpwFlange,
    verifiedMaxErrMm: 0, verifiedMaxErrDeg: 0,
  };
  return verifyOpwAdapter(chain, adapter);
}

/** Always verify the command-value chain, including a restored Unity home frame. */
function verifyOpwAdapter(chain: JointChainParams, adapter: OpwAdapter): OpwAdapter | OpwAdapterRejection {
  const { params, sign, offsetDeg, baseFromChain, tcpToOpwFlange } = adapter;
  const scale = new Vector3(1, 1, 1), pos = new Vector3(), quat = new Quaternion(), chainMatrix = new Matrix4();
  const opwPose: RobotPose = { pos: [0, 0, 0], quat: [0, 0, 0, 1] };
  adapter.verifiedMaxErrMm = 0; adapter.verifiedMaxErrDeg = 0;
  const drives = [0, 0, 0, 0, 0, 0], theta = new Float64Array(6);
  const primes = [2, 3, 5, 7, 11, 13];
  const mapped = new Matrix4();
  for (let sample = 1; sample <= 64; sample++) {
    for (let i = 0; i < 6; i++) {
      const low = chain.jointLimits?.lower[i] ?? -Infinity;
      const high = chain.jointLimits?.upper[i] ?? Infinity;
      const lower = Number.isFinite(low) ? low : (Number.isFinite(high) ? high - 340 : -170);
      const upper = Number.isFinite(high) ? high : (Number.isFinite(low) ? low + 340 : 170);
      drives[i] = lower + (upper - lower) * halton(sample, primes[i]);
      theta[i] = sign[i] * (drives[i] - offsetDeg[i]) * DEG2RAD;
    }
    const tcp = chainFk(chain, drives).tcp;
    chainMatrix.compose(pos.fromArray(tcp.pos), quat.fromArray(tcp.quat), scale);
    mapped.multiplyMatrices(baseFromChain, chainMatrix).multiply(tcpToOpwFlange);
    pos.setFromMatrixPosition(mapped);
    quat.setFromRotationMatrix(mapped);
    opwForward(params, theta, opwPose);
    const errMm = Math.hypot(pos.x - opwPose.pos[0], pos.y - opwPose.pos[1], pos.z - opwPose.pos[2]) * 1000;
    const dot = Math.abs(quat.x * opwPose.quat[0] + quat.y * opwPose.quat[1]
      + quat.z * opwPose.quat[2] + quat.w * opwPose.quat[3]);
    const errDeg = 2 * Math.acos(Math.min(1, dot)) * RAD2DEG;
    adapter.verifiedMaxErrMm = Math.max(adapter.verifiedMaxErrMm, Number.isFinite(errMm) ? errMm : Infinity);
    adapter.verifiedMaxErrDeg = Math.max(adapter.verifiedMaxErrDeg, Number.isFinite(errDeg) ? errDeg : Infinity);
  }
  if (adapter.verifiedMaxErrMm >= 0.01 || adapter.verifiedMaxErrDeg >= 0.01) {
    return {
      rejected: `OPW FK verification failed: ${adapter.verifiedMaxErrMm} mm, ${adapter.verifiedMaxErrDeg} deg`,
      measuredMaxErrMm: adapter.verifiedMaxErrMm,
    };
  }
  return adapter;
}

// Synchronous pose conversion scratch, shared across adapters; no per-call objects.
const poseMatrix = new Matrix4();
const posePosition = new Vector3();
const poseQuaternion = new Quaternion();
const unitScale = new Vector3(1, 1, 1);

/**
 * TcpNode chain pose -> canonical OPW flange -> core Unity input, without allocations.
 * Applies Topw = B*Tchain*C; the core must use toolOffset=0, elbowInUnityX=false.
 * This only prepares an input. Every returned IK slot still needs chain-FK
 * validation before selection/application (plan-2305 R3-2), even with an adapter.
 * Inputs may alias outputs; conversion is synchronous and invokes no callbacks.
 */
export function chainPoseToPieperInput(
  adapter: OpwAdapter, posChain: ArrayLike<number>, quatChain: ArrayLike<number>,
  outPos: Vec3, outQuat: Quat,
): void {
  posePosition.set(posChain[0], posChain[1], posChain[2]);
  poseQuaternion.set(quatChain[0], quatChain[1], quatChain[2], quatChain[3]);
  poseMatrix.compose(posePosition, poseQuaternion, unitScale)
    .premultiply(adapter.baseFromChain).multiply(adapter.tcpToOpwFlange);
  posePosition.setFromMatrixPosition(poseMatrix);
  poseQuaternion.setFromRotationMatrix(poseMatrix);
  outPos[0] = posePosition.x; outPos[1] = posePosition.y; outPos[2] = posePosition.z;
  outQuat[0] = poseQuaternion.x; outQuat[1] = poseQuaternion.y;
  outQuat[2] = poseQuaternion.z; outQuat[3] = poseQuaternion.w;
  mirrorPositionRightHandedPieper(outPos);
  mirrorQuaternionRightHandedPieper(outQuat);
}

/** Convert core OPW degrees to drives, without wrapping, clamping or allocations. */
export function pieperAnglesToDrives<T extends number[] | Float64Array>(
  adapter: OpwAdapter, thetaDeg: ArrayLike<number>, out: T,
): T {
  for (let i = 0; i < 6; i++) out[i] = adapter.sign[i] * thetaDeg[i] + adapter.offsetDeg[i];
  return out;
}
