// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Constant-screen-size scaling helpers — the same approach the FloorGizmo uses
 * in `_sync`: pick a world-space scale each frame so an object spans a fixed
 * number of screen pixels regardless of camera distance or zoom.
 *
 * Used for snap-point markers and the snap-flip rotate icon so they stay a
 * consistent on-screen size like the transform gizmo.
 */

import { MathUtils, Vector3 } from 'three';
import type { Camera, Object3D, OrthographicCamera, PerspectiveCamera } from 'three';

const _wp = new Vector3();
const _ws = new Vector3();

/** World units per screen pixel at `worldPos` for the active camera. */
export function worldPerPixelAt(
  camera: PerspectiveCamera | OrthographicCamera,
  canvasHeight: number,
  worldPos: Vector3,
): number {
  const h = canvasHeight || 1;
  const persp = camera as PerspectiveCamera;
  if (persp.isPerspectiveCamera) {
    const dist = camera.position.distanceTo(worldPos);
    return (2 * Math.tan((persp.fov * MathUtils.DEG2RAD) / 2) * dist) / h;
  }
  const ortho = camera as OrthographicCamera;
  return (ortho.top - ortho.bottom) / ortho.zoom / h;
}

/**
 * World units per screen pixel at `worldPos`, read from the camera's CURRENT
 * projection matrix (plan-2562).
 *
 * Unlike {@link worldPerPixelAt}, which uses the euclidean camera distance and
 * the camera's fov/zoom fields, this takes the point's view-space position and
 * the clip `w` of the projection matrix actually rendered with:
 * `2 |w| / (|P[1][1]| * H)`. That is perspective `-z_view * 2 tan(fov/2) / (H * zoom)`,
 * orthographic `(top - bottom) / (H * zoom)`, and stays exact for every frame of the
 * perspective/orthographic tween, which lerps `projectionMatrix` while the camera
 * type, fov and zoom stay unchanged (rv-camera-manager `tickProjectionAnimation`).
 * An offset of N pixels in the camera's right/up plane at that point is then exactly
 * N pixels on screen, anywhere in the view. Reads `camera.matrixWorld` (rigid, inverted
 * by its columns) and `camera.projectionMatrix`; the caller keeps both current.
 * Allocation-free.
 */
export function worldPerPixelAtDepth(
  camera: Camera,
  canvasHeight: number,
  worldPos: Vector3,
): number {
  const m = camera.matrixWorld.elements, p = camera.projectionMatrix.elements;
  const dx = worldPos.x - m[12], dy = worldPos.y - m[13], dz = worldPos.z - m[14];
  // View-space coordinates: projections on the camera axes (columns), scale removed.
  const vx = (dx * m[0] + dy * m[1] + dz * m[2]) / ((m[0] * m[0] + m[1] * m[1] + m[2] * m[2]) || 1);
  const vy = (dx * m[4] + dy * m[5] + dz * m[6]) / ((m[4] * m[4] + m[5] * m[5] + m[6] * m[6]) || 1);
  const vz = (dx * m[8] + dy * m[9] + dz * m[10]) / ((m[8] * m[8] + m[9] * m[9] + m[10] * m[10]) || 1);
  const w = p[3] * vx + p[7] * vy + p[11] * vz + p[15];
  return (2 * Math.abs(w)) / ((Math.abs(p[5]) || 1) * (canvasHeight || 1));
}

/**
 * Scale `node` so it spans ~`targetPx` screen pixels regardless of camera
 * distance / zoom (constant screen size). Compensates for the parent chain's
 * world scale so it works under scaled groups (e.g. mm→m CAD roots).
 *
 * Returns the world-space size applied (useful for hit-test radii).
 */
export function applyScreenSpaceScale(
  node: Object3D,
  targetPx: number,
  camera: PerspectiveCamera | OrthographicCamera,
  canvasHeight: number,
): number {
  node.getWorldPosition(_wp);
  const worldSize = targetPx * worldPerPixelAt(camera, canvasHeight, _wp);
  let parentScale = 1;
  if (node.parent) {
    node.parent.getWorldScale(_ws);
    parentScale = Math.max(Math.abs(_ws.x), Math.abs(_ws.y), Math.abs(_ws.z)) || 1;
  }
  node.scale.setScalar(worldSize / parentScale);
  return worldSize;
}
