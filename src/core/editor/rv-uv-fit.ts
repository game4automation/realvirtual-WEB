// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-uv-fit — the rule-code UV helpers on top of `generateUVs` (plan-2480 Phase 4):
 * `fitUVs` (0..1 over the extent in the dominant plane) and `orientedPlanarUVs`
 * (planar, metres, same orientation rule). Both use the one deterministic frame
 * of `rv-uv-plane-frame` (convention documented there). Only the lazy rule API
 * imports this module; nothing of the eager graph may.
 */

import { BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { generateUVs, type GenerateUVsResult } from './rv-uv-generate';
import { orientedPlaneFrame } from './rv-uv-plane-frame';

/**
 * Planar projection onto the oriented plane frame: UVs in metres (`worldScale`), deterministic
 * orientation (never mirrored, see `rv-uv-plane-frame`). The input is not modified; throws like
 * {@link generateUVs} for a geometry `uvSkipReason` refuses.
 */
export function orientedPlanarUVs(geometry: BufferGeometry, worldScale: Vector3 = new Vector3(1, 1, 1)): GenerateUVsResult {
  const pos = geometry.getAttribute('position');
  const sx = Math.abs(worldScale.x) || 1, sy = Math.abs(worldScale.y) || 1, sz = Math.abs(worldScale.z) || 1;
  const P = new Float64Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) { P[i * 3] = pos.getX(i) * sx; P[i * 3 + 1] = pos.getY(i) * sy; P[i * 3 + 2] = pos.getZ(i) * sz; }
  const index = geometry.getIndex();
  const tri: number[] = [];
  const count = index ? index.count : pos.count;
  for (let i = 0; i < count; i++) tri.push(index ? index.getX(i) : i);
  const { u, v } = orientedPlaneFrame(P, tri);
  return generateUVs(geometry, 'planar', worldScale, { planeAxes: { u, v } });
}

/**
 * Fit UVs: u, v in 0..1 over the extent of the geometry in its dominant plane, so an image shows once
 * on the face. The oriented planar projection, normalised. A zero extent along an axis maps to 0 — never
 * NaN. The input is not modified; throws like {@link generateUVs} for a geometry `uvSkipReason` refuses.
 */
export function fitUVs(geometry: BufferGeometry): GenerateUVsResult {
  const result = orientedPlanarUVs(geometry);
  const uv = result.geometry.getAttribute('uv') as BufferAttribute;
  const a = uv.array as Float32Array;
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (let i = 0; i < uv.count; i++) {
    for (let k = 0; k < 2; k++) {
      const v = a[i * 2 + k];
      if (Number.isFinite(v)) { if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
    }
  }
  for (let i = 0; i < uv.count; i++) {
    for (let k = 0; k < 2; k++) {
      const span = hi[k] - lo[k];
      const v = a[i * 2 + k];
      a[i * 2 + k] = span > 1e-12 && Number.isFinite(v) ? (v - lo[k]) / span : 0;
    }
  }
  uv.needsUpdate = true;
  return result;
}
