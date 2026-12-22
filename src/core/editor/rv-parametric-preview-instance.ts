// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4 } from 'three';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { BakedAsset } from '../engine/rv-bake-chunk';
import type { AssetOverrides } from '../engine/rv-asset-reference';
import { HIGHLIGHT_OVERLAY_LAYER } from '../engine/rv-group-registry';
import { refreshWorldMatricesDeep } from '../engine/rv-node-transform';
import type { ParametricPreviewLease } from './rv-parametric-preview-service';

export interface ParametricPreviewSource {
  baked: BakedAsset;
  /** The real placement (layout) or family (asset editor), never a name/path. */
  original: Object3D;
  overrides?: AssetOverrides | null;
  pivot: boolean;
  overlay: boolean;
}

/** Materialise while detached, including nested references. No host registration.
 * Only the instance lease is released here; shared chunks belong to the cache. */
export async function createParametricPreviewInstance(
  viewer: RVViewer, source: ParametricPreviewSource, current: () => boolean,
): Promise<ParametricPreviewLease> {
  let missing: unknown;
  const instancer = viewer.placements.createPreviewInstancer(error => { missing = error; });
  const root = instancer.createRoot(source.baked);
  root.userData._rvSynthetic = true;
  let alive = true;
  let shown = false;
  let oldVisible = source.original.visible;
  const release = () => {
    if (!alive) return;
    alive = false;
    root.removeFromParent();
    if (shown && !source.overlay) source.original.visible = oldVisible;
    instancer.release(root);
    instancer.dispose();
    viewer.sceneScale?.invalidate();
    viewer.markRenderDirty();
  };
  try {
    instancer.materialize(root, source.baked, {
      id: root.uuid, label: '', catalogId: '', synthetic: true,
      overrides: source.overrides, pivot: source.pivot,
      // Layout content derives its own library scope from the baked source key.
      // The editor's private snapshot belongs to the document being authored.
      ...(source.overlay ? { scope: viewer.currentModelScope } : {}),
    }, { synthetic: true, isLive: () => alive && current(), missing: (_entry, error) => { missing = error; } });
    await instancer.whenMaterialized();
    if (missing) throw missing;
    // Never attach to the document: export and its identity index cannot see it.
    if (source.overlay) root.traverse(node => { node.layers.set(HIGHLIGHT_OVERLAY_LAYER); });
    root.matrixAutoUpdate = false;
    return {
      show() {
        if (!alive || !current()) return;
        const original = source.original;
        original.updateWorldMatrix(true, false);
        viewer.scene.updateWorldMatrix(true, false);
        root.matrix.copy(new Matrix4().copy(viewer.scene.matrixWorld).invert()).multiply(original.matrixWorld);
        if (!source.overlay) { oldVisible = original.visible; original.visible = false; }
        root.visible = oldVisible;
        viewer.scene.add(root);
        refreshWorldMatricesDeep(root);
        shown = true;
        // The previewed variant may be larger than the committed one: near/far must follow it.
        viewer.sceneScale?.invalidate();
        viewer.markRenderDirty();
      },
      release,
    };
  } catch (error) { release(); throw error; }
}
