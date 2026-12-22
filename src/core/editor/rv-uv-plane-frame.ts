// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-uv-plane-frame — the deterministic in-plane frame behind `fitUVs` and the
 * rule API's `planar` on small meshes (plan-2480 Phase 4).
 *
 * CONVENTION (one rule): with the face normal n (area-weighted triangle winding;
 * for a closed or ambiguous mesh the thin axis of the points, signed so its
 * largest component is positive), the image is NOT mirrored when looked at
 * against n, i.e. (u × v) · n > 0 (v = n × u). u is one of the four directions
 * of the minimum-area bounding rectangle of the points in the plane (so a square
 * rotated inside its plane still maps onto the unit square). Of those four, u is
 * the one pointing most along the preferred world axis: the world axis among X, Z,
 * Y (in this order, a later one only wins by a clear margin) with the longest
 * projection into the plane. Aspect ratio never decides: a 100 x 400 rectangle in
 * XY gets u along +X, v along +Y, exactly like `THREE.PlaneGeometry`.
 * A plane facing +Y (in XZ) therefore gets u = +X, v = -Z; facing +X (in YZ)
 * u = +Z, v = -Y.
 *
 * The covariance eigenvectors are NOT used for the in-plane axes: for equal
 * eigenvalues (a square) they have no defined direction.
 */

import { eigenSymmetric3 } from './rv-shape-analysis';

export type Vec3 = [number, number, number];

const WORLD: Vec3[] = [[1, 0, 0], [0, 0, 1], [0, 1, 0]]; // X, Z, Y
const EPS = 1e-9;

const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const sub = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] - k * b[0], a[1] - k * b[1], a[2] - k * b[2]];

/** Normal of the dominant plane of `P` (xyz triples) with triangle corner indices `tri`. */
function planeNormal(P: Float64Array, tri: ArrayLike<number>): Vec3 {
  const N: Vec3 = [0, 0, 0];
  let area = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const a = tri[t] * 3, b = tri[t + 1] * 3, c = tri[t + 2] * 3;
    const c3 = cross([P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]]);
    N[0] += c3[0]; N[1] += c3[1]; N[2] += c3[2];
    area += len(c3);
  }
  if (area > 0 && len(N) >= 0.1 * area) return unit(N);
  // Closed or degenerate: the thin axis of the points, sign fixed by its largest component.
  const n = P.length / 3;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += P[i * 3]; cy += P[i * 3 + 1]; cz += P[i * 3 + 2]; }
  cx /= n; cy /= n; cz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (let i = 0; i < n; i++) {
    const dx = P[i * 3] - cx, dy = P[i * 3 + 1] - cy, dz = P[i * 3 + 2] - cz;
    xx += dx * dx; xy += dx * dy; xz += dx * dz; yy += dy * dy; yz += dy * dz; zz += dz * dz;
  }
  const v = eigenSymmetric3([[xx / n, xy / n, xz / n], [xy / n, yy / n, yz / n], [xz / n, yz / n, zz / n]]).vectors[2] as Vec3;
  const m = Math.max(Math.abs(v[0]), Math.abs(v[1]), Math.abs(v[2]));
  const lead = Math.abs(v[0]) >= m - EPS ? v[0] : Math.abs(v[1]) >= m - EPS ? v[1] : v[2];
  return unit(lead < 0 ? [-v[0], -v[1], -v[2]] : v);
}

/** Convex hull (monotone chain) of 2D points. */
function hull(pts: [number, number][]): [number, number][] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cr = (o: [number, number], a: [number, number], b: [number, number]): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const q of p) { while (lower.length >= 2 && cr(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cr(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/** The frame: u, v unit in-plane axes with (u × v) · n > 0, and the normal n. */
export function orientedPlaneFrame(P: Float64Array, tri: ArrayLike<number>): { u: Vec3; v: Vec3; n: Vec3 } {
  const n = planeNormal(P, tri);
  // Preferred world axis: longest projection into the plane, X, Z, Y on a tie.
  let pref: Vec3 = [1, 0, 0], best = -1;
  for (const w of WORLD) {
    const proj = sub(w, n, dot(w, n));
    if (len(proj) > best + 1e-6) { best = len(proj); pref = unit(proj); }
  }
  // Arbitrary in-plane basis for the 2D hull.
  const h = Math.abs(n[0]) <= Math.abs(n[1]) && Math.abs(n[0]) <= Math.abs(n[2]) ? WORLD[0] : Math.abs(n[1]) <= Math.abs(n[2]) ? WORLD[2] : WORLD[1];
  const e1 = unit(sub(h, n, dot(h, n)));
  const e2 = cross(n, e1);
  const pts: [number, number][] = [];
  for (let i = 0; i < P.length / 3; i++) { const p: Vec3 = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]; pts.push([dot(p, e1), dot(p, e2)]); }
  const hp = hull(pts);
  // Minimum-area bounding rectangle: its sides are the candidate directions.
  let a: Vec3 = pref, bestArea = Infinity;
  for (let i = 0; i < hp.length && hp.length >= 3; i++) {
    const j = (i + 1) % hp.length;
    const dx = hp[j][0] - hp[i][0], dy = hp[j][1] - hp[i][1];
    const l = Math.hypot(dx, dy);
    if (l < EPS) continue;
    const ux = dx / l, uy = dy / l;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of hp) {
      const pu = q[0] * ux + q[1] * uy, pv = -q[0] * uy + q[1] * ux;
      u0 = Math.min(u0, pu); u1 = Math.max(u1, pu); v0 = Math.min(v0, pv); v1 = Math.max(v1, pv);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (bestArea === Infinity || area < bestArea - 1e-12 * Math.max(1, bestArea)) {
      bestArea = area;
      a = unit([e1[0] * ux + e2[0] * uy, e1[1] * ux + e2[1] * uy, e1[2] * ux + e2[2] * uy]);
    }
  }
  const b = cross(n, a);
  let u: Vec3 = a, score = dot(a, pref);
  for (const c of [b, [-a[0], -a[1], -a[2]] as Vec3, [-b[0], -b[1], -b[2]] as Vec3]) {
    if (dot(c, pref) > score + EPS) { score = dot(c, pref); u = c; }
  }
  return { u, v: cross(n, u), n };
}
