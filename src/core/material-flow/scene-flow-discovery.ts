// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-flow-discovery.ts — the scene rule on top of the dual discovery in `registry.ts`.
 *
 * Its own module (not `registry.ts`) because the registry is on the startup path and both users
 * load on demand: the DES scene binding and the private experiment Base key.
 */

import type { Object3D } from 'three';
import { RV_PLACEMENT_DISABLED_KEY } from '../engine/rv-authored-keys';
import type { MaterialFlowDefinition } from './define-material-flow';
import { resolveNodeMaterialFlows } from './registry';

/** True if `node` is the ROOT of a placed LayoutObject (carries the marker). */
function isLayoutObjectRoot(node: Object3D): boolean {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  return !!(rv && rv.LayoutObject);
}

/**
 * The definitions a scene node binds to in DES — {@link resolveNodeMaterialFlows} with the scene
 * rule for the match name: a placed LayoutObject root matches by its asset name (node name minus
 * the `_N` duplicate suffix), every other node by payload only. The DES scene binding binds through
 * this, and the experiment Base key reads the effective component types through it, so both see
 * the same components (a name-only `RobotHandling_1` placement included). Pure.
 */
export function sceneNodeMaterialFlows(node: Object3D): MaterialFlowDefinition[] {
  if (node.userData?.[RV_PLACEMENT_DISABLED_KEY] === true) return [];
  if (isLayoutObjectRoot(node)) return resolveNodeMaterialFlows(node, node.name.replace(/_\d+$/, ''));
  const defs = resolveNodeMaterialFlows(node, '');
  if (defs.length === 0) return defs;
  // The placement root owns the component of its part (plan-2667 P1: DES ids stay
  // `<placement address>@<type>`). It binds a type from its own or carried payload
  // (`carriesToPlacementRoot`, e.g. a stamped `AGVStacker.glb`) or, for the types that
  // still bind by name (engine-owned Sink/Source, D9; Agv, A3), from its name glob
  // (`*Sink*` on a placed `PalletSink.glb` binds at `Sink_V2`, the node models, scripts
  // and snapshots address). The payload of the same type on a node INSIDE that placement
  // (the asset root) must not bind a second time: that twin is a second DES component
  // nothing feeds. A payload node outside any placement, or of a type its placement root
  // does not bind, binds as before.
  const placement = placementRootAbove(node);
  if (!placement || placement.userData?.[RV_PLACEMENT_DISABLED_KEY] === true) return defs;
  const atRoot = new Set(resolveNodeMaterialFlows(placement, placement.name.replace(/_\d+$/, '')).map((def) => def.type));
  return defs.filter((def) => !atRoot.has(def.type));
}

/** The nearest LayoutObject root strictly above `node`, or null. */
function placementRootAbove(node: Object3D): Object3D | null {
  for (let cur = node.parent; cur; cur = cur.parent) if (isLayoutObjectRoot(cur)) return cur;
  return null;
}
