// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { isUnresolvedReferenceNode } from '../engine/rv-asset-reference';
import { isRuntimeHelperNode } from './rv-runtime-helper-node';

/**
 * Remove runtime helper nodes from the export clone (in place). The grouped
 * raycast BVH parks invisible `__raycastBVH*` meshes INSIDE the asset root
 * (static under the root, kinematic under Drive nodes) — baking those merged
 * position-only mega-meshes into the saved GLB would bloat it and duplicate
 * every part's geometry. The export runs with `onlyVisible: false` (authored
 * hidden nodes must survive the bake), so every runtime overlay that used to
 * be dropped for being invisible is pruned explicitly here — same markers the
 * raycast collector skips (rv-raycast-geometry.ts).
 */
export function pruneRuntimeHelpers(root: Object3D): void {
  const junk: Object3D[] = [];
  root.traverse((node) => {
    if (isRuntimeHelperNode(node)) junk.push(node);
  });
  for (const node of junk) node.removeFromParent();
}

/**
 * THE one definition of what {@link exportAssetGlb} drops from the tree it
 * writes (plan-765 F5): true when `node` leaves the export together with its
 * whole subtree — a runtime helper ({@link pruneRuntimeHelpers}) or a child of
 * an unresolved reference node, i.e. composed content
 * ({@link pruneComposedReferenceSubtrees}).
 *
 * Meant for a walk that SKIPS the subtree of a node it answers true for: a
 * descendant of a composed child is not tested itself, exactly as the prune
 * never descends there. Neither prune removes the export root, so a walk does
 * not ask about its own root.
 *
 * It exists so a count over the LIVE tree (the save guard) sees the node set
 * the file will contain without cloning; the two prunes keep their in-place
 * loops on the clone but share their rules with this predicate.
 */
export function exportPrunePredicate(node: Object3D): boolean {
  if (isRuntimeHelperNode(node)) return true;
  const parent = node.parent;
  return parent !== null && isUnresolvedReferenceNode(parent);
}

/**
 * Take LIVE ENGINE OBJECTS off `userData` for the duration of the clone, and
 * give them back (plan-711 fix round).
 *
 * `Object3D.copy` clones `userData` with `JSON.parse(JSON.stringify(...))`, so
 * one engine object parked there does not degrade the export — it THROWS, and
 * the whole save (or, on the shared-document return leg, the whole handover)
 * fails with a "Converting circular structure to JSON" that names nothing the
 * user can act on. That is not hypothetical: a running scene parks its moving
 * units on the nodes they occupy (`_muRef` → `RVMovingUnit` → `node` →
 * `userData`, a closed circle) and its instanced pools on the pool mesh
 * (`_muPool`), and since scene and editor share a document those trees are
 * exactly what the editor exports.
 *
 * Narrow by construction, so the output is provably unchanged:
 *
 *  - only `_`-prefixed keys are considered, and {@link sanitizeUserDataForExport}
 *    deletes every one of them from the clone anyway — nothing detached here
 *    could ever have reached the file;
 *  - only CLASS INSTANCES are detached (`constructor !== Object`, arrays
 *    excluded). The runtime MARKERS the prune reads (`_rvGizmo`,
 *    `_highlightOverlay`, `_rvEnergyChainProxy`, `_muSelectable`, …) are plain
 *    booleans and stay exactly where they are.
 *
 * @returns the undo, which the caller MUST run (in a `finally`) — these
 *   references are how the live scene finds its own objects.
 */
export function detachLiveUserData(root: Object3D): () => void {
  const parked: Array<[Record<string, unknown>, string, unknown]> = [];
  root.traverse((node) => {
    const ud = node.userData as Record<string, unknown>;
    for (const key of Object.keys(ud)) {
      if (!key.startsWith('_')) continue;
      const value = ud[key];
      if (typeof value !== 'object' || value === null) continue;
      if (Array.isArray(value) || value.constructor === Object) continue;
      parked.push([ud, key, value]);
      delete ud[key];
    }
  });
  return () => { for (const [ud, key, value] of parked) ud[key] = value; };
}

