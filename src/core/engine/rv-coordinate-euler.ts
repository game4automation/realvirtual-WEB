// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
import { mirrorQuaternionGltfUnity } from './rv-coordinate-utils';

/** Inverse component boundary, canonical Unity angles in [0, 360).
 * atan2 with the measured cos(X) stays accurate close to +/-90 degrees;
 * Euler.setFromQuaternion's broad singularity threshold would lose those poses.
 * At the actual singularity choose Z=0, preserving the represented rotation.
 * Authored values remain separate: do not canonicalize an unchanged editor value.
 */
export function gltfQuaternionToUnityEulerDeg(value: Readonly<{ x: number; y: number; z: number; w: number }>): Vector3 {
  const tuple: [number, number, number, number] = [value.x, value.y, value.z, value.w];
  mirrorQuaternionGltfUnity(tuple);
  const m = new Matrix4().makeRotationFromQuaternion(new Quaternion().fromArray(tuple).normalize()).elements;
  const cosX = Math.hypot(m[1], m[5]);
  const x = Math.atan2(-m[9], cosX);
  const y = cosX > 1e-12 ? Math.atan2(m[8], m[10]) : Math.atan2(-m[2], m[0]);
  const z = cosX > 1e-12 ? Math.atan2(m[1], m[5]) : 0;
  const degrees = (r: number): number => {
    const d = ((MathUtils.radToDeg(r) % 360) + 360) % 360;
    return Math.abs(d - 360) < 1e-10 || Math.abs(d) < 1e-10 ? 0 : d;
  };
  return new Vector3(degrees(x), degrees(y), degrees(z));
}

