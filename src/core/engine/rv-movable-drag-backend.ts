// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Quaternion, Vector3, type Object3D } from 'three';
import { ensureMovableTransform, refreshWorldMatricesDeep } from './rv-node-transform';

/** Solver-neutral pose port. Phase A supplies only the free-node transform backend. */
export interface MovablePose { position: Vector3; quaternion: Quaternion; scale?: Vector3 }
export interface MovableDragBackend {
  readonly supportsRotation: boolean;
  capture(): MovablePose;
  write(pose: MovablePose): void;
}
export function transformDragBackend(node: Object3D): MovableDragBackend {
  return {
    supportsRotation: true,
    capture() {
      // Live local TRS is already authoritative. A world/local decomposition here
      // would corrupt the drag-start snapshot with floating-point roundoff.
      // Only loader-frozen nodes need their local TRS materialized first.
      if (!node.matrixAutoUpdate || !node.matrixWorldAutoUpdate) ensureMovableTransform(node);
      return { position: node.position.clone(), quaternion: node.quaternion.clone(), scale: node.scale.clone() };
    },
    write(pose) {
      // Materializing a live node must not perturb its existing scale either.
      const scale = pose.scale ?? (node.matrixAutoUpdate && node.matrixWorldAutoUpdate ? node.scale.clone() : undefined);
      ensureMovableTransform(node);
      node.position.copy(pose.position);
      node.quaternion.copy(pose.quaternion);
      if (scale) node.scale.copy(scale);
      refreshWorldMatricesDeep(node);
    },
  };
}
