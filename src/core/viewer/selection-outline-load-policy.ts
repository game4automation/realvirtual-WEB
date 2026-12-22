// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { InstancedMesh, Mesh, Object3D } from 'three';
import { hasExplicitOverlayChoice, isOverlayVisible, setOverlayAutomaticDefault } from '../overlay-visibility-store';
import { hideInstruction, showInstruction } from '../hmi/instruction-store';

/**
 * Measured 28.11. (headless, dev PC): two demo robot cells 0.14-0.15 M triangles, a mid-size
 * assembly line 2.7 M, a large private customer plant 16.9 M. On the large plant the outline added
 * 155 draw calls, ~16.9 M triangles in the outline depth pass and ~+5 ms per frame (15.4 -> 20.5 ms avg).
 * The OutlinePass re-renders the depth of the whole scene, so the cost scales with scene triangles
 * (~0.3 ms per million), not with the selection. 8 M keeps typical cells and mid-size lines ON
 * (< ~2.5 ms) and switches plant-sized models OFF.
 */
export const SELECTION_OUTLINE_AUTO_OFF_TRIANGLES = 8_000_000;
const HINT_ID = 'selection-outline-auto-off';

/** Clear model-scoped state on unload; persisted user choices are untouched. */
export function clearSelectionOutlineLoadDefault(): void {
  setOverlayAutomaticDefault('selection-outline', null);
  hideInstruction(HINT_ID);
}

/** Read only the final render tree, including baked chunks and materialized placements.
 *  Never touches chunk indices, visibility or picking; invisible subtrees cost nothing. */
export function countRenderedModelTriangles(root: Object3D): number {
  for (let parent = root.parent; parent; parent = parent.parent) if (!parent.visible) return 0;
  let triangles = 0;
  root.traverseVisible(node => {
    const mesh = node as Mesh;
    if (!mesh.isMesh || mesh.layers.mask === 0) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (!materials.some(material => material.visible)) return;
    const count = mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position')?.count ?? 0;
    triangles += Math.floor(count / 3) * ((mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh).count : 1);
  });
  return triangles;
}

/** One instance belongs to one load, including its deferred placements. */
export class SelectionOutlineLoadPolicy {
  private applied = false;

  apply(root: Object3D): void {
    if (this.applied) return;
    this.applied = true;
    hideInstruction(HINT_ID);
    const large = countRenderedModelTriangles(root) > SELECTION_OUTLINE_AUTO_OFF_TRIANGLES;
    setOverlayAutomaticDefault('selection-outline', large ? false : null);
    if (large && !hasExplicitOverlayChoice('selection-outline') && !isOverlayVisible('selection-outline')) {
      showInstruction({
        id: HINT_ID,
        text: 'Selection outline off for large model — enable in Display ▸ Overlays',
        anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast',
        autoClearAfterMs: 6000, source: 'selection-outline',
      });
    }
  }
}
