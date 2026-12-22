// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-external-axis-frame.ts - the analytic frame of an external axis (plan-2397 Phase 2): F0, the rail direction and
 * the pose conversions. Loads on demand with the feature `external-axis` (NF8); the engine core reaches it through
 * the hooks of `rv-external-axis-link.ts` only. See there for the frame contract.
 */

import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three';
import type { Object3D } from 'three';
import { writeDriveLocalTransform } from './rv-drive';
import { targetPoseInBase } from './rv-ik-solver';
import type { Vec3 } from './rv-robot-fk';
import type { ExternalAxisFrame, ExternalAxisLink } from './rv-external-axis-link';

const _m = new Matrix4(), _d0 = new Matrix4(), _l = new Matrix4(), _s = new Vector3(1, 1, 1);
const _p = new Vector3(), _q = new Quaternion(), _axis = new Vector3(), _bq = new Quaternion(), _bp = new Vector3();
const _m3 = new Matrix3(), _v = new Vector3();

/** Local matrix of a node from its TRS (not `.matrix`: a frozen node keeps a valid TRS, never a stale matrix flag). */
function localOf(node: Object3D, out: Matrix4): Matrix4 {
  return out.compose(node.position, node.quaternion, node.scale);
}

type MutableExternalAxisFrame = { -readonly [K in keyof ExternalAxisFrame]: ExternalAxisFrame[K] };

/** Retained output for callers evaluating the rail frame in a motion tick. */
export function createExternalAxisFrame(): MutableExternalAxisFrame {
  return { f0World: new Matrix4(), direction: [0, 0, 0], unitsPerMm: 0, chainToMm: new Matrix3() };
}

/**
 * Compute the frame of the external axis analytically (see the header). Returns null when the robot is not
 * carried by the rail drive (the robot node is no descendant of the drive node) or the direction is degenerate.
 *
 * `F0 = parentWorld(drive) * D0 * Lstatic`, with `D0` the local matrix of the drive node at drive position 0
 * (home TRS plus the displacement of `Offset`) and `Lstatic` the product of the local matrices from the drive
 * node down to the robot node. The direction is the displacement of one drive millimetre in the parent frame,
 * brought into the F0 frame by the inverse linear part of `D0 * Lstatic`.
 */
export function computeExternalAxisFrame(link: ExternalAxisLink, out = createExternalAxisFrame()): ExternalAxisFrame | null {
  const drive = link.drive;
  const node = drive.node;
  const robotNode = link.robot.node;
  _l.identity();
  for (let n: Object3D | null = robotNode; n !== node; n = n.parent) {
    if (!n) return null;
    _l.premultiply(localOf(n, _m));
  }
  drive.getHomeLocalPosition(_bp);
  drive.getHomeLocalQuaternion(_bq);
  drive.getAxis(_axis);
  const offset = drive.Offset;
  // A linear drive leaves the quaternion alone: D0 keeps the home rotation of a rotated rail node.
  _q.copy(_bq);
  writeDriveLocalTransform(false, _axis, _bp, _bq, offset, drive.positionToLocalOffset(offset), _p, _q);
  _d0.compose(_p, _q, _s.set(node.scale.x, node.scale.y, node.scale.z));
  const lin = _m.copy(_d0).multiply(_l);
  const f0World = out.f0World;
  if (node.parent) f0World.copy(node.parent.matrixWorld).multiply(lin); else f0World.copy(lin);
  // Displacement of one drive millimetre in the parent frame, then into F0.
  const perMm = drive.positionToLocalOffset(1);
  const dirParent = _v.copy(_axis).applyQuaternion(_bq).multiplyScalar(perMm);
  _m3.setFromMatrix4(lin).invert();
  const dirF0 = dirParent.applyMatrix3(_m3);
  const unitsPerMm = dirF0.length();
  if (!(unitsPerMm > 1e-15) || !Number.isFinite(unitsPerMm)) return null;
  const direction = out.direction;
  direction[0] = dirF0.x / unitsPerMm; direction[1] = dirF0.y / unitsPerMm; direction[2] = dirF0.z / unitsPerMm;
  // Chain vector -> physical rail millimetres: the WORLD length of the vector over the world length of one rail
  // millimetre (a drive position is physical mm whatever the node scale, component-model rule 7). The FULL linear
  // part of F0 is used, so a non-uniformly scaled node converts every direction correctly, not just the rail's.
  const chainToWorld = out.chainToMm.setFromMatrix4(f0World);
  const worldPerMm = _v.set(direction[0], direction[1], direction[2]).applyMatrix3(chainToWorld).length() * unitsPerMm;
  if (!(worldPerMm > 1e-15) || !Number.isFinite(worldPerMm)) return null;
  out.unitsPerMm = unitsPerMm; chainToWorld.multiplyScalar(1 / worldPerMm);
  return out;
}

/** Physical rail-millimetre length of a chain-frame vector (see `ExternalAxisFrame.chainToMm`). */
export function chainLengthMm(frame: ExternalAxisFrame, dx: number, dy: number, dz: number): number {
  return _v.set(dx, dy, dz).applyMatrix3(frame.chainToMm).length();
}

/** Target world matrix -> pose in F0 (robot-local chain frame at rail value 0). */
export function poseInF0(frame: ExternalAxisFrame, targetMatrixWorld: Matrix4, outPos: [number, number, number],
  outQuat: [number, number, number, number]): void {
  targetPoseInBase(frame.f0World, targetMatrixWorld, outPos, outQuat, 'chain');
}

/** Pose in F0 -> pose in the base at rail value `eMm`: the position loses the rail displacement, the orientation is unchanged. */
export function poseInBaseAt(frame: ExternalAxisFrame, eMm: number, posF0: Vec3, outPos: [number, number, number]): void {
  const k = eMm * frame.unitsPerMm;
  outPos[0] = posF0[0] - frame.direction[0] * k;
  outPos[1] = posF0[1] - frame.direction[1] * k;
  outPos[2] = posF0[2] - frame.direction[2] * k;
}

