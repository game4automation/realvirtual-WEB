// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Quaternion, Vector3, type Object3D } from 'three';
import { mirrorPositionGltfUnity, unityPositionToGltf } from '../engine/rv-coordinate-utils';
import { gridPosition } from './rv-storage-grid';
import type { RVStorageLocations } from './rv-storage-locations';

/** Live glTF world position in metres; never capture a placement's world pose at build. */
export function worldOf(storage: RVStorageLocations, slot: number): Vector3 | null {
  if (storage.groupOf(slot) === undefined) return null;
  let world: Vector3;
  if (storage.frameGrid) {
    const p = gridPosition(storage.frameGrid, slot);
    if (typeof p === 'string') return null;
    storage.node.updateWorldMatrix(true, false);
    world = storage.node.localToWorld(unityPositionToGltf(p.along / 1000, p.up / 1000, p.depth / 1000));
  } else {
    const node = storage.resolvePlaceNode(slot);
    if (!node) return null;
    world = node.getWorldPosition(new Vector3());
  }
  return world;
}

/** Physical mm in ref's world orientation (R2-2), without removing its scale. */
export function poseOf(storage: RVStorageLocations, slot: number, ref: Object3D): { x: number; y: number; z: number } | null {
  const world = worldOf(storage, slot);
  if (!world) return null;
  world.sub(ref.getWorldPosition(new Vector3()))
    .applyQuaternion(ref.getWorldQuaternion(new Quaternion()).invert()).multiplyScalar(1000);
  const position: [number, number, number] = [world.x, world.y, world.z];
  mirrorPositionGltfUnity(position);
  return { x: position[0], y: position[1], z: position[2] };
}
