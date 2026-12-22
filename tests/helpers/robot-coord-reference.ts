// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Independent row-major reference copied from the Phase-0 spike; no export imports.
type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

type M4 = number[];

export function quatToM4(q: Readonly<Quat>, t: Readonly<Vec3>): M4 {
  const [x, y, z, w] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), t[0],
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), t[1],
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), t[2],
    0, 0, 0, 1,
  ];
}

export function mul(a: M4, b: M4): M4 {
  const r = new Array(16).fill(0);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j];
    r[i * 4 + j] = s;
  }
  return r;
}

const MH: M4 = [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; // Rz(180), its own inverse

export function scaleT(m: M4, s: number): M4 {
  const r = m.slice();
  r[3] *= s; r[7] *= s; r[11] *= s;
  return r;
}

export function maxRotDiff(a: M4, b: M4): number {
  let d = 0;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
}

export function posOf(m: M4): Vec3 { return [m[3], m[7], m[11]]; }

export function transposeRot(m: M4): M4 {
  return [m[0], m[4], m[8], m[3], m[1], m[5], m[9], m[7], m[2], m[6], m[10], m[11], 0, 0, 0, 1];
}

/** Independent reference: the glTF base-relative pose seen in the vendor frame. */
export function referenceVendor(gltfBaseRel: M4): M4 {
  return scaleT(mul(mul(MH, gltfBaseRel), MH), 1000);
}

