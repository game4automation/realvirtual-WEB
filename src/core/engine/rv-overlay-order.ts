// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Vector3, type Camera, type Object3D } from 'three';
import { overlayLayerMask } from './rv-group-registry';

const overlayMask = overlayLayerMask();

const point = new Vector3();
function groupOrder(object: Object3D, camera: Camera): number {
  // Picking uses the navigation camera; overlays render in a separate layer pass.
  const mask = object.layers.mask & overlayMask ? overlayMask : camera.layers.mask;
  for (let parent = object.parent; parent; parent = parent.parent) {
    if ((parent.layers.mask & mask) && (parent as Object3D & { isGroup?: boolean }).isGroup) return parent.renderOrder;
  }
  return 0;
}

/** Front first: inverse of Three's transparent draw order, including equal-depth ties. */
export function compareOverlayOrder(a: Object3D, b: Object3D, camera: Camera): number {
  const order = groupOrder(b, camera) - groupOrder(a, camera) || b.renderOrder - a.renderOrder;
  if (order) return order;
  const az = point.setFromMatrixPosition(a.matrixWorld).project(camera).z;
  const bz = point.setFromMatrixPosition(b.matrixWorld).project(camera).z;
  return az - bz || b.id - a.id;
}
