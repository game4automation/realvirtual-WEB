// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { getAssetOverrides, type AssetOverrides } from '../../core/engine/rv-asset-reference';
import type { RVViewer } from '../../core/rv-viewer';
import type { LayoutStore, PlacedComponent } from './rv-layout-store';
import { pointDeleteOps } from '../../core/hmi/point-delete-ops';
import { getSceneStore } from '../../core/hmi/scene/scene-store-singleton';
import { freshOpId } from '../../core/ops/rv-op-utils';
import { capturePlacementIdentity, type PlacementRestoreOptions } from './placement-restore-identity';
import type { LayoutPlannerPlugin } from './index';

/** Shared point gate, consumer cleanup and placement removal in one history step. */
export async function removePlannerPlacements(
  viewer: RVViewer,
  store: LayoutStore,
  ids: string[],
  roots: Object3D[],
  removeFromScene: (id: string) => void,
  refreshHierarchy: () => void,
  force = false,
): Promise<void> {
  const cleanup = viewer.registry ? pointDeleteOps(viewer.registry, roots, viewer.currentModelRoot, { force }) : [];

  const sceneStore = getSceneStore(), document = sceneStore?.document;
  const model = viewer.currentModelRoot, registry = viewer.registry;
  const planner = viewer.getPlugin?.<LayoutPlannerPlugin>('layout-planner');
  // clear() synchronously restores pivot members to their authored parents and
  // queues the final pose. Wait for the channel's commit (or refusal) BEFORE
  // reading records or starting the deletion transaction.
  viewer.selectionManager.clear();
  await planner?.whenPlacementTransformsSettled?.();
  if (getSceneStore() !== sceneStore || sceneStore?.document !== document
    || viewer.currentModelRoot !== model || viewer.registry !== registry) {
    throw new DOMException('The document for this placement deletion is no longer active', 'AbortError');
  }

  // Snapshot all placements BEFORE mutation so each removePlacement op
  // carries the full record for undo.
  const placedNow = store.getSnapshot().placed;
  const snapsById = new Map<string, PlacedComponent>();
  const liveById = new Map<string, AssetOverrides | null>();
  const identityById = new Map<string, PlacementRestoreOptions>();
  for (const id of ids) {
    const snap = placedNow.find(c => c.id === id);
    if (snap) snapsById.set(id, { ...snap });
    const root = roots.find(r => r.userData._layoutId === id);
    if (root) {
      liveById.set(id, structuredClone(getAssetOverrides(root)));
      identityById.set(id, capturePlacementIdentity(viewer, root, planner?.getPlacementParent?.()));
    }
  }

  const removeOne = (id: string): void => {
    removeFromScene(id);
    store.removeComponent(id);
  };

  if (sceneStore) {
    // Single composite op → single undo restores all deleted items.
    await sceneStore.withTransaction(
      ids.length > 1 ? `Delete ${ids.length} items` : 'Delete item',
      async () => {
        for (const op of cleanup) await sceneStore.applyOp(op);
        for (const id of ids) {
          const snap = snapsById.get(id);
          const identity = identityById.get(id);
          // The root's runtime path, found by the placement's identity (`_layoutId`)
          // while it is still registered: the op drops the edits booked inside it.
          const root = roots.find(r => r.userData._layoutId === id);
          const nodePath = root && viewer.registry?.getPathForNode(root);
          const siblingIndex = root?.parent?.children.indexOf(root);
          removeOne(id);
          if (snap) {
            await sceneStore.applyOp({
              id: freshOpId(), ts: Date.now(), schemaV: 1,
              kind: 'removePlacement', placementId: id, placement: snap,
              ...(liveById.has(id) ? { liveAssetOverrides: liveById.get(id)! } : {}),
              ...identity,
              ...(siblingIndex !== undefined ? { siblingIndex } : {}),
              ...(nodePath ? { nodePath } : {}),
            });
          }
        }
      },
    );
  } else {
    // SceneStore not available (boot/test) — still perform the removal.
    if (cleanup.length) throw new Error('A document is required to delete a shared point with undo');
    for (const id of ids) removeOne(id);
  }

  store.autoSave();
  refreshHierarchy();
  // markShadowsDirty so the deleted assets' shadows clear from the map.
  viewer.markShadowsDirty();
}
