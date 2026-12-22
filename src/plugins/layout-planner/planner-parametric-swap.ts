// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { BakedAsset } from '../../core/engine/rv-bake-chunk';
import { getAssetOverrides, setAssetOverrides, type AssetOverrides } from '../../core/engine/rv-asset-reference';
import { awaitParametricRequest, checkParametricRequest, type ParametricRunOptions } from '../../core/engine/rv-parametric-request';
import type { PlacedComponent, LayoutStore } from './rv-layout-store';
import type { RVViewer } from '../../core/rv-viewer';
import type { PlacementInstancer, PlacementRef } from '../../core/engine/rv-placement-instancer';
import type { DocumentScope } from '../../core/library/library-origin';
import { NodeRegistry } from '../../core/engine/rv-node-registry';
import { clearOverrideOrphanedProblemsAt } from '../../core/hmi/problems-store';

/** Prepare off-scene. The host publishes synchronously after the final guard;
 * no second asynchronous asset load is allowed between removal and insertion. */
export async function swapParametricPlacement(
  record: PlacedComponent, old: Object3D, overrides: AssetOverrides | null,
  current: () => boolean, run: ParametricRunOptions,
  prepare: () => Promise<BakedAsset>,
  publish: (record: PlacedComponent, baked: BakedAsset) => Promise<Object3D | null>,
  finish: () => void,
  ready: () => Promise<void>,
): Promise<boolean> {
  const saved = getAssetOverrides(old);
  const baked = await awaitParametricRequest(prepare(), run.signal);
  checkParametricRequest(run.signal);
  if (!current()) return false;
  const next: PlacedComponent = { ...record };
  if (overrides) next.assetOverrides = overrides; else delete next.assetOverrides;
  const node = await publish(next, baked);
  checkParametricRequest(run.signal);
  if (!current() || !node) return false;
  if (saved) setAssetOverrides(node, saved);
  finish();
  await awaitParametricRequest(ready(), run.signal);
  checkParametricRequest(run.signal);
  return current();
}

/** Internal host seam for the command-only swap; no command policy in index.ts. */
export interface ParametricSwapHost {
  store: LayoutStore;
  _viewer: RVViewer | null;
  _placements: PlacementInstancer;
  _objectMap: Map<string, Object3D>;
  _documentScope(): DocumentScope;
  _removePlacedFromScene(id: string): void;
  _buildPlacementFromRecord(record: PlacedComponent, url?: string, baked?: BakedAsset, parent?: Object3D): Promise<Object3D | null>;
  _scheduleSnapPairingRebuild(): void;
  _refreshHierarchy(): void;
  _selectObject(id: string): void;
}

/** Materialise the replacement in the authored parent and retain its file identity.
 * Both commands and undo/redo rebuild here; no live object is re-parented. */
export async function publishParametricPlacement(
  host: ParametricSwapHost, record: PlacedComponent, old: Object3D, baked?: BakedAsset,
): Promise<Object3D | null> {
  const parent = old.parent ?? undefined, registry = host._viewer?.registry;
  const oldPath = NodeRegistry.computeNodePath(old) || old.name;
  host._removePlacedFromScene(record.id);
  host.store.updateAssetOverrides(record.id, record.assetOverrides);
  // The new root applies overrides while still detached. Retire verdicts at
  // the old authored path too; materialisation republishes any current orphans.
  clearOverrideOrphanedProblemsAt(oldPath);
  const node = await host._buildPlacementFromRecord(record, undefined, baked, parent);
  if (node) registry?.replaceGltfNodeSource(old, node);
  return node;
}

/** Command-only publication guard; interactive rebuilds retain their existing path. */
export async function rematerializeCommandPlacement(
  host: ParametricSwapHost, ref: PlacementRef, reselectPaths: string[] | null,
  rec: PlacedComponent, old: Object3D, overrides: AssetOverrides | null, isCurrent: () => boolean,
  run: import('../../core/engine/rv-parametric-request').ParametricRunOptions,
): Promise<boolean> {
  const id = rec.id;
  const wasSelected = host.store.getSnapshot().selectedId === id;
  // A viewer selection INSIDE the old placement (e.g. its parametric family node,
  // picked in the hierarchy) holds node objects that the rebuild disposes: the
  // inspector then shows the old values and the slider snaps back after a
  // committed edit (nighttest 2026-11-08). Re-resolve those selected paths to
  // the rebuilt nodes. `select(samePath)` is a no-op, so `selectPaths` is used.
  return swapParametricPlacement(rec, old, overrides, isCurrent, run,
    () => host._placements.resolveBaked(ref, { overrides, scope: host._documentScope(),
      requireParametricSuccess: true, signal: run.signal, parametricRun: run }),
    async (nextRec, baked) => {
      if (!isCurrent() || host._objectMap.get(id) !== old) return null;
      return publishParametricPlacement(host, nextRec, old, baked);
    }, () => {
      host._scheduleSnapPairingRebuild(); host._refreshHierarchy();
      if (reselectPaths) host._viewer?.selectionManager.selectPaths(reselectPaths);
      else if (wasSelected) host._selectObject(id);
      host._viewer?.markRenderDirty();
    }, () => host._placements.whenMaterialized());
}
