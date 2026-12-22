// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Matrix4 } from 'three';

export type PlacementFrameCheck = { ok: true } | {
  ok: false;
  reason: 'scaled' | 'non-uniform' | 'mirrored' | 'degenerate' | 'sheared';
  scale: [number, number, number];
};

/** Check the complete WORLD frame, before decomposing or changing the scene. */
export function assertRigidPlacementFrame(matrix: Matrix4, tol = 1e-6): PlacementFrameCheck {
  const e = matrix.elements;
  const scale: [number, number, number] = [
    Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]),
  ];
  const fail = (reason: Exclude<PlacementFrameCheck, { ok: true }>['reason']): PlacementFrameCheck =>
    ({ ok: false, reason, scale });
  if (!e.every(Number.isFinite) || scale.some(s => s <= tol)
    || Math.abs(e[3]) > tol || Math.abs(e[7]) > tol || Math.abs(e[11]) > tol || Math.abs(e[15] - 1) > tol) {
    return fail('degenerate');
  }
  if (matrix.determinant() < 0) return fail('mirrored');
  // Shear must remain visible even when the basis lengths also differ. Callers
  // may accept orthogonal scale while still requiring a decomposable rotation.
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    const dot = e[a * 4] * e[b * 4] + e[a * 4 + 1] * e[b * 4 + 1] + e[a * 4 + 2] * e[b * 4 + 2];
    if (Math.abs(dot) > tol * scale[a] * scale[b]) return fail('sheared');
  }
  const largest = Math.max(...scale);
  if (Math.max(...scale) - Math.min(...scale) > tol * largest) return fail('non-uniform');
  if (scale.some(s => Math.abs(s - 1) > tol)) return fail('scaled');
  return { ok: true };
}
