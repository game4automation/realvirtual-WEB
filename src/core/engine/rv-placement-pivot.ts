// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Placement pivot normalization — the ONE definition of where a planner
 * placement's origin sits inside its content.
 *
 * Historically this lived in the layout planner (`model-cache.ts`) and ran only
 * on the PLACE path, when a library GLB is dragged into the scene. Since
 * plan-397 phase 6 a saved scene stores placements as geometry-less
 * `AssetReference` nodes and composition re-fetches the referenced file on
 * every load — so the same normalization has to run on the COMPOSE path too,
 * or a library file whose own root sits off-origin (Unity-authored exports
 * routinely do) comes back shifted by exactly that internal offset. That was
 * visible as the "scattered" DemoPlanner layout: every placement ROOT at its
 * authored position, every composed child dragging its file-local offset in.
 *
 * Core-owned so `rv-glb-compose` may call it without importing a plugin; the
 * planner re-exports it from `model-cache.ts` unchanged.
 */

import { Box3, Vector3 } from 'three';
import type { Object3D } from 'three';
import { RV_DRIVE_HOME_KEY, type DriveHomePose } from './rv-pre-bake-keys';

const _pivotBox = new Box3();
const _pivotCenter = new Vector3();
const _pivotWorld = new Vector3();
const _pivotOrigPos = new Vector3();
const _pivotOrigScale = new Vector3();

/** Marker component name written by the Unity WebPivot MonoBehaviour into
 *  rv_extras. Presence of this key within the asset signals an explicit,
 *  hand-authored pivot point that overrides the auto AABB pivot. */
const WEB_PIVOT_KEY = 'WebPivot';

/**
 * Find this asset's first WebPivot marker, including the root itself.
 * Nested references/placements own their markers: skip those nodes AND their
 * content, before checking for a marker carried onto a nested placement root.
 * The supplied root may itself be a reference/placement whose content we own.
 * Multiple markers in one asset are not supported; depth-first order wins.
 */
export function findWebPivotMarker(root: Object3D): Object3D | null {
  function visit(node: Object3D): Object3D | null {
    const ud = node.userData;
    const rv = ud?.realvirtual as Record<string, unknown> | undefined;
    if (node !== root && (typeof ud?._layoutNestedOf === 'string'
      || typeof ud?._layoutId === 'string' || ud?._rvPlacementPending === true
      || rv?.AssetReference || rv?.PlacementMeta)) return null;
    if (rv?.[WEB_PIVOT_KEY]) return node;
    for (const child of node.children) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  }
  return visit(root);
}

/**
 * `WebPivot.MountHeight` of this asset's marker (see {@link findWebPivotMarker}) in
 * metres: the height of the mounting plane above the floor at which the layout
 * planner places the part (plan-2592 K4). 0 without a marker, without the field,
 * or for a non-positive value: the part keeps today's floor / drop behaviour.
 */
export function webPivotMountHeight(root: Object3D): number {
  const mm = Number(findWebPivotMarker(root)?.userData.realvirtual.WebPivot.MountHeight);
  return mm > 0 ? mm / 1000 : 0;
}

/**
 * Recalculate pivot so the local origin lands at either:
 *   1. an explicit Unity-authored WebPivot marker child (if present), or
 *   2. the bottom-center of the model's full axis-aligned bounding box.
 *
 * WebPivot path: the marker's world position is taken as the new origin —
 * both XZ and Y come from the marker. Use this when a library object needs
 * its rotation/snap origin somewhere other than the AABB floor-center
 * (e.g. a robot mounted on a wall, a fixture with an off-center base).
 *
 * AABB path: XZ = AABB centroid, Y = AABB.min.y. Predictable and explicit;
 * asymmetric models (robot with long arm overhang, L-shaped fixture) get a
 * pivot at the AABB centroid above the floor — that's the documented
 * fallback. Callers that need a contact-footprint pivot should provide a
 * WebPivot marker instead.
 *
 * In both cases every direct child of `obj` is shifted by the negative
 * offset so the visual position of the geometry is unchanged. Idempotent:
 * content that already has its pivot at the origin is shifted by ~zero,
 * which is what allows the compose path to run it unconditionally on
 * planner placements.
 */
export function pivotToFloorCenter(obj: Object3D): void {
  // We compute everything in obj's LOCAL space so the offsets we add to
  // child.position (which are local-space values) line up with the AABB
  // that Three.js' setFromObject reports (which is world-space). To bridge
  // the two, temporarily neutralize obj's own transform — then world-space
  // coordinates _are_ obj's local-space coordinates. Without this step,
  // any non-zero obj.position would offset the gizmo from the mesh by
  // exactly obj.position (Unity-authored library objects whose root sat at
  // a non-origin position are the typical trigger).
  //
  // plan-757 Phase 2 (spike S2, review F12): the same holds for obj's
  // ANCESTORS. A top-level placement hangs under the layout root at the world
  // origin, but a NESTED placement (a reference node inside a placed asset)
  // hangs under an instance that sits wherever the user put it — and a grafted
  // reference (`compose()`) under a transformed CAD sub-assembly likewise.
  // `setFromObject` would then measure the parent's world offset into the
  // pivot (Slide at −10 instead of 0, tests/placement-pivot.test.ts). So obj
  // is measured DETACHED: unlinked from its parent for the duration, re-linked
  // at the same index afterwards, no `add`/`remove` events. Callers refresh
  // `matrixWorld` after the pivot anyway (`materialize`, `compose`).
  const parent = obj.parent;
  const index = parent ? parent.children.indexOf(obj) : -1;
  if (parent && index >= 0) {
    parent.children.splice(index, 1);
    obj.parent = null;
  }
  try {
    pivotToFloorCenterDetached(obj);
  } finally {
    if (parent && index >= 0) {
      parent.children.splice(index, 0, obj);
      obj.parent = parent;
    }
  }
}

function pivotToFloorCenterDetached(obj: Object3D): void {
  _pivotOrigPos.copy(obj.position);
  _pivotOrigScale.copy(obj.scale);
  const origRotX = obj.rotation.x;
  const origRotY = obj.rotation.y;
  const origRotZ = obj.rotation.z;
  obj.position.set(0, 0, 0);
  obj.rotation.set(0, 0, 0);
  // Bounds and marker positions must be local offsets, independent of the
  // placement's saved scale (plan-2679). Restore the full pose afterwards.
  obj.scale.set(1, 1, 1);
  // Explicit (F12): `updateMatrixWorld` recomposes the LOCAL matrix only for a
  // `matrixAutoUpdate` node — a frozen root (loader Phase 11 turned it off, or
  // a caller that never turned it on) would be measured through its stale
  // matrix, parent offset and all.
  obj.updateMatrix();
  obj.updateMatrixWorld(true);

  const marker = findWebPivotMarker(obj);
  let offsetX: number;
  let offsetY: number;
  let offsetZ: number;

  if (marker) {
    // WebPivot wins. With obj reset to identity, the marker's world position
    // _is_ its position in obj's local space — which is exactly the value
    // we need to subtract from every direct child.
    marker.getWorldPosition(_pivotWorld);
    offsetX = -_pivotWorld.x;
    offsetY = -_pivotWorld.y;
    offsetZ = -_pivotWorld.z;
  } else {
    _pivotBox.setFromObject(obj);
    if (_pivotBox.isEmpty()) {
      obj.position.copy(_pivotOrigPos);
      obj.rotation.set(origRotX, origRotY, origRotZ);
      obj.scale.copy(_pivotOrigScale);
      if (!obj.matrixAutoUpdate) obj.updateMatrix();
      return;
    }
    _pivotBox.getCenter(_pivotCenter);
    offsetX = -_pivotCenter.x;
    offsetZ = -_pivotCenter.z;
    offsetY = -_pivotBox.min.y;
  }

  for (const child of obj.children) {
    child.position.x += offsetX;
    child.position.y += offsetY;
    child.position.z += offsetZ;
    // Static chunk meshes of a baked placement are `matrixAutoUpdate=false`
    // (plan-753): the shift must reach their local matrix by hand.
    if (!child.matrixAutoUpdate) child.updateMatrix();
  }

  obj.position.copy(_pivotOrigPos);
  obj.rotation.set(origRotX, origRotY, origRotZ);
  obj.scale.copy(_pivotOrigScale);
  // A frozen root gets its authored matrix back by hand — the caller's
  // `updateMatrixWorld(true)` will not recompose it either.
  if (!obj.matrixAutoUpdate) obj.updateMatrix();
}

/**
 * `pivotToFloorCenter` + the plan-757 §2.4 rule (R11): a shift of a node
 * shifts its home stamp. The pivot moves the DIRECT children of the instance
 * root; a drive among them carries the `Drive` hook's home stamp (JSON-cloned
 * from the template, authored frame), and `initDrive()` prefers that stamp
 * over the live transform — so without this step the first `applyToNode()`
 * would silently undo the pivot for exactly those drives (fixture (h)). The
 * delta is measured per child, so the rule holds whatever the pivot decided.
 */
export function pivotWithDriveHomeStamps(root: Object3D): void {
  const children = root.children;
  const before = new Float64Array(children.length * 3);
  for (let i = 0; i < children.length; i++) {
    const p = children[i].position;
    before[i * 3] = p.x; before[i * 3 + 1] = p.y; before[i * 3 + 2] = p.z;
  }
  pivotToFloorCenter(root);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const home = child.userData?.[RV_DRIVE_HOME_KEY] as DriveHomePose | undefined;
    if (!home || !Array.isArray(home.p)) continue;
    const dx = child.position.x - before[i * 3];
    const dy = child.position.y - before[i * 3 + 1];
    const dz = child.position.z - before[i * 3 + 2];
    if (dx === 0 && dy === 0 && dz === 0) continue;
    home.p = [home.p[0] + dx, home.p[1] + dy, home.p[2] + dz];
  }
}
