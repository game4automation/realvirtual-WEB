// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { JointChainParams } from './rv-ik-solver';
import { isScaraChain } from './rv-robot-chain';
import { chainFk, quatRotate, type Vec3 } from './rv-robot-fk';

/** Dimensionless signature threshold, sin(1 degree), for elbow and wrist alike.
 * Within this small singular band, neighbouring branches remain continuous, so
 * preserve the seed-nearest choice (including the 0.03 degree elbow in LOP #810).
 * Clearly defined opposite branches outside the band still refuse.
 */
const TOOL_CHANGE_SINGULAR_SIGNATURE_BAND = Math.sin(Math.PI / 180);

/** Signed, dimensionless volume. Zero means the branch is singular/undefined. */
function side(a: Vec3, b: Vec3, c: Vec3): number {
  const scale = Math.hypot(...a) * Math.hypot(...b) * Math.hypot(...c);
  if (scale < 1e-15) return 0;
  return ((a[1] * b[2] - a[2] * b[1]) * c[0]
    + (a[2] * b[0] - a[0] * b[2]) * c[1]
    + (a[0] * b[1] - a[1] * b[0]) * c[2]) / scale;
}

/** Use the measured chain, including its joint zero rotations and reversed axes.
 * A sign of an authored angle alone is not an elbow/wrist configuration.
 * TCP offsets do not enter either signature, so a tool change cannot relabel it.
 */
function configuration(chain: JointChainParams, angles: readonly number[]): [number, number] {
  const frames = chainFk(chain, angles).frames;
  const axis = (index: number): Vec3 => quatRotate(frames[index].quat,
    [chain.axisDir[index * 3], chain.axisDir[index * 3 + 1], chain.axisDir[index * 3 + 2]]);
  const scara = isScaraChain(chain);
  if (!scara && frames.length !== 6) return [0, 0];
  const shoulder = frames[scara ? 0 : 1].pos, elbow = frames[scara ? 1 : 2].pos, wrist = frames[scara ? 2 : 3].pos;
  const upper = elbow.map((v, i) => v - shoulder[i]) as Vec3;
  const lower = wrist.map((v, i) => v - elbow[i]) as Vec3;
  return [side(upper, lower, axis(scara ? 1 : 2)), scara ? 0 : side(axis(3), axis(4), axis(5))];
}

/** Singular signatures keep authoring's seed-nearest choice; defined flips refuse. */
export function sameToolChangeConfiguration(chain: JointChainParams, taught: readonly number[], candidate: readonly number[]): boolean {
  const a = configuration(chain, taught), b = configuration(chain, candidate);
  return a.every((value, i) => Math.abs(value) < TOOL_CHANGE_SINGULAR_SIGNATURE_BAND
    || Math.abs(b[i]) < TOOL_CHANGE_SINGULAR_SIGNATURE_BAND || Math.sign(value) === Math.sign(b[i]));
}
