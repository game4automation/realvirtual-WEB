// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Shared inverse of the unityEuler field boundary, used by authoring and the coupled runtime. */
import { Euler, MathUtils, Quaternion } from 'three';
import { mirrorQuaternionGltfUnity } from './rv-coordinate-utils';

export function gltfQuaternionToUnityEulerDeg(value: Quaternion): [number, number, number] {
  const tuple: [number, number, number, number] = [value.x, value.y, value.z, value.w];
  mirrorQuaternionGltfUnity(tuple);
  const e = new Euler().setFromQuaternion(new Quaternion().fromArray(tuple), 'YXZ');
  return [MathUtils.radToDeg(e.x), MathUtils.radToDeg(e.y), MathUtils.radToDeg(e.z)];
}
