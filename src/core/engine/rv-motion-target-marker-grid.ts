// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Vector3, type Matrix4 } from 'three';
import { unityPositionToGltf } from './rv-coordinate-utils';

/** Read-only WEB interpretation of the MotionTarget grid, without a Private import.
 * CountX * CountY * CountZ <= 64; X runs fastest. Pitch crosses the Unity/mm
 * boundary once. Invalid authored grids retain their point-zero handle.
 */
export interface MotionTargetMarkerGrid {
  countX: number; countY: number; points: number; pitch: Vector3;
}
export function motionTargetMarkerGrid(raw: Readonly<Record<string, unknown>>): MotionTargetMarkerGrid {
  const x = Number(raw.CountX ?? 1), y = Number(raw.CountY ?? 1), z = Number(raw.CountZ ?? 1);
  const stored = raw.Pitch as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
  const px = Number(stored?.x ?? 0), py = Number(stored?.y ?? 0), pz = Number(stored?.z ?? 0);
  const valid = [x, y, z].every(n => Number.isInteger(n) && n >= 1 && n <= 64) && x * y * z <= 64
    && [px, py, pz].every(Number.isFinite) && !(x > 1 && px === 0 || y > 1 && py === 0 || z > 1 && pz === 0);
  return { countX: valid ? x : 1, countY: valid ? y : 1, points: valid ? x * y * z : 1,
    pitch: unityPositionToGltf(px, py, pz).multiplyScalar(.001) };
}

const xAxis = new Vector3(), yAxis = new Vector3(), zAxis = new Vector3();
/** Parity with the documented motionTargetGridOffset formula: Gram-Schmidt
 * on world columns in X/Y/Z order retains mirroring while removing scale and
 * shear. No decomposition and no allocation in a follow update.
 */
export function motionTargetMarkerOffset(world: Matrix4, grid: MotionTargetMarkerGrid, k: number, out: Vector3): Vector3 {
  if (k === 0) return out.set(0, 0, 0);
  const ix = k % grid.countX, rest = (k - ix) / grid.countX, iy = rest % grid.countY, iz = (rest - iy) / grid.countY;
  world.extractBasis(xAxis, yAxis, zAxis);
  xAxis.normalize(); yAxis.addScaledVector(xAxis, -yAxis.dot(xAxis)).normalize();
  zAxis.addScaledVector(xAxis, -zAxis.dot(xAxis)).addScaledVector(yAxis, -zAxis.dot(yAxis)).normalize();
  return out.set(0, 0, 0).addScaledVector(xAxis, ix * grid.pitch.x)
    .addScaledVector(yAxis, iy * grid.pitch.y).addScaledVector(zAxis, iz * grid.pitch.z);
}
