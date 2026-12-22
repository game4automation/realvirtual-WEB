// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Classify pre-placed MUs and restore the visibility authored before traversal. */

import { Box3, Vector3, type Object3D } from 'three';
import { carriedRootKeysOf } from './rv-carried-root-keys';
import { debug } from './rv-debug';
import { RVMovingUnit } from './rv-mu';
import { computeMUColliderFrameBox, isMUNode } from './rv-mu-collider-bounds';
import { readLoadSeatDepth } from './rv-mu-load';
import { isLayoutPlacementRoot, resolveSpawnParent } from './rv-source';
import type { RVTransportManager } from './rv-transport-manager';

// ─── Pre-placed MUs (plan-516) ──────────────────────────────────────────

/** Authored `visible` of every MU node the traversal hid (template or not). */
export const authoredMUVisibility = new WeakMap<Object3D, boolean>();

/**
 * Classify the MU nodes of ONE document (plan-516 F1) — the main model, or one
 * placement through {@link classifyPlacedPreplacedMUs}: an MU is a Source
 * TEMPLATE when a registered Source references it — as its own node or as its
 * resolved `ThisObjectAsMU` template — or references one of its ancestors;
 * a placement root carrying the MU of its direct child template stays a
 * template too (neutral wrapper).
 * Every other MU is PRE-PLACED. Pre-placed MUs become visible again (the
 * traversal hid every MU), get a snapshot of their authored pose and a
 * collider-sized {@link RVMovingUnit}, and are handed to the transport manager
 * — which registers them for simulation only at sim start
 * (`activatePreplaced`).
 *
 * MUST run after the sources' `init()` (their `muTemplate` is resolved there),
 * so a logic-gated load calls it at the gate release, not at load.
 * Idempotent: an MU node already registered is skipped, so a second call
 * (gate release after a partial classification) registers nothing twice.
 *
 * The walk stops at every placement root BELOW `root`: a placement classifies
 * its own MUs when it is integrated (plan-791), a nested one included. `root`
 * itself is always inside, so the call for a placement root covers exactly that
 * placement — its root node too, when the placed asset's root is an MU.
 * Not for authoring loads (the caller does not call it there). `excluded` are
 * nodes whose components never initialise (a less-trusted referenced frame):
 * their sources are unknown, so their MUs stay hidden.
 *
 * @param owners the placement roots the MUs belong to, innermost first
 *   (`classifyPlacedPreplacedMUs` passes them; the main model has none).
 * @returns the MUs classified by THIS call.
 */
export function classifyPreplacedMUs(
  root: Object3D,
  transportManager: RVTransportManager,
  excluded?: ReadonlySet<Object3D> | null,
  owners?: readonly Object3D[],
): RVMovingUnit[] {
  const found = collectPreplacedMUNodes(root, transportManager, excluded);

  root.updateMatrixWorld(true);
  const box = new Box3();
  const created: RVMovingUnit[] = [];
  for (const node of found) {
    const visible = authoredMUVisibility.get(node) ?? true;
    node.visible = visible;
    const parent = node.parent;
    if (!parent) continue;
    computeMUColliderFrameBox(node, box);
    const half = box.isEmpty() ? undefined : box.getSize(new Vector3()).multiplyScalar(0.5);
    const center = box.isEmpty() ? undefined : box.getCenter(new Vector3());
    const mu = new RVMovingUnit(node, '', half, center);
    mu.preplaced = true;
    // plan-2016 S5 Codex fix: sensors detect a pre-placed MU's ACTIVE colliders
    // too (triggers included), like a spawned one.
    mu.refreshDetectionShape();
    mu.loadSeatDepth = readLoadSeatDepth(node); // plan-577 F2 (re-read at every activation)
    mu.snapshot = {
      parent,
      position: node.position.clone(),
      quaternion: node.quaternion.clone(),
      scale: node.scale.clone(),
      visible,
    };
    transportManager.registerPreplaced(mu, resolveSpawnParent(root, node), owners);
    created.push(mu);
    debug('loader', `MU pre-placed: ${node.name}`);
  }
  return created;
}

/**
 * Classify the pre-placed MUs of ONE placement (plan-791): the MU nodes of
 * `placementRoot` no Source references — the root itself included, nested
 * placements excluded (each classifies its own). The MUs are recorded with
 * their placement roots, so {@link RVTransportManager.unregisterPreplacedOf}
 * releases them when this placement or one around it leaves the scene.
 *
 * MUST run after the placement's components were initialised (its Sources
 * resolved their templates): a gated placement calls it at the gate release.
 * Idempotent.
 *
 * @returns the MUs classified by THIS call.
 */
export function classifyPlacedPreplacedMUs(
  placementRoot: Object3D,
  transportManager: RVTransportManager,
): RVMovingUnit[] {
  const owners: Object3D[] = [placementRoot];
  for (let p = placementRoot.parent; p; p = p.parent) {
    if (isLayoutPlacementRoot(p)) owners.push(p);
  }
  return classifyPreplacedMUs(placementRoot, transportManager, null, owners);
}

/**
 * Every placement root at or below `root`, outermost first (plan-791) — what a
 * gate release classifies once the held components are initialised.
 */
export function collectPlacementRoots(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  root.traverse((node) => { if (isLayoutPlacementRoot(node)) out.push(node); });
  return out;
}

/**
 * Authoring loads (asset editor, its test session): give every MU node no
 * Source references its authored visibility back. The traversal hid every MU,
 * and an authoring load never runs {@link classifyPreplacedMUs} — so without
 * this an asset whose root IS an MU (a pallet, a product) opened empty.
 * Source templates stay hidden (the Source shows its own ghost). Nothing is
 * registered for simulation; only `.visible` is restored.
 */
export function revealAuthoredMUs(
  root: Object3D,
  transportManager: RVTransportManager,
  excluded?: ReadonlySet<Object3D> | null,
): void {
  for (const node of collectPreplacedMUNodes(root, transportManager, excluded)) {
    node.visible = authoredMUVisibility.get(node) ?? true;
  }
}

/** The MU nodes below `root` no registered Source references (plan-516 F1 classification). */
function collectPreplacedMUNodes(
  root: Object3D,
  transportManager: RVTransportManager,
  excluded?: ReadonlySet<Object3D> | null,
): Object3D[] {
  const referenced = new Set<Object3D>();
  for (const source of transportManager.sources) {
    referenced.add(source.node);
    if (source.muTemplate) referenced.add(source.muTemplate);
  }
  const found: Object3D[] = [];
  // Inside a placement EVERY node carries `_layoutObject` (the planner and the
  // instancer stamp the whole subtree), so only another placement root ends the
  // walk there. From the main model the marker still ends it: content of a
  // placement is never the main model's (plan-791).
  const insidePlacement = isLayoutPlacementRoot(root) || root.userData?._layoutObject === true;
  const visit = (node: Object3D, underTemplate: boolean): void => {
    const ud = node.userData;
    if (node !== root && (isLayoutPlacementRoot(node) || (!insidePlacement && ud?._layoutObject === true))) return;
    if (ud?._isSourceGhost || ud?._isGhostOverlay || ud?._isSourcePreview) return;
    // A neutral placement wrapper takes the asset root's MU, while its Source
    // (or a Source's resolved template) stays on the direct child asset root.
    // The carried MU is still that Source's template, never a second live MU.
    const carriedTemplate = isLayoutPlacementRoot(node) && carriedRootKeysOf(node).includes('MU')
      && node.children.some((child) => !isLayoutPlacementRoot(child) && referenced.has(child));
    const template = underTemplate || referenced.has(node) || carriedTemplate;
    if (!template && isMUNode(node) && !excluded?.has(node) && !transportManager.isPreplacedNode(node)) {
      found.push(node);
    }
    for (const child of node.children) visit(child, template);
  };
  visit(root, false);
  return found;
}
