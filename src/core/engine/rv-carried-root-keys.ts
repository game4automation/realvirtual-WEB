// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { fieldReferenceContext, referenceContextOf } from './rv-reference-context';
import type { ReferenceReadOptions } from './rv-node-registry';

/**
 * plan-774 review fix E1: runtime key (leading `_`, never exported) on a
 * placement root — the `userData.realvirtual` keys {@link carryRootComponents}
 * copied from the asset root (absent in the file that holds the root).
 */
export const RV_CARRIED_ROOT_KEYS_KEY = '_rvCarriedRootKeys';

/**
 * Runtime mark (plan-2667 follow-up, decision A) on the identity Group that
 * `ensureNeutralPlacementRoot` puts around a part root with its own transform: the bake
 * registry moves that part root's carried components to the placement root.
 */
export const RV_NEUTRAL_WRAPPER_KEY = '_rvNeutralWrapper';

/** The component keys the bake registry carried onto `root` (empty when none). */
export function carriedRootKeysOf(root: Object3D): string[] {
  const keys = root.userData?.[RV_CARRIED_ROOT_KEYS_KEY];
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
}

/** plan-2580: runtime key — the asset root's identity id; `#<id>` addresses the placement root. */
export const RV_CARRIED_ROOT_ID_KEY = '_rvCarriedRootId';

/** The override address of `component` when it was carried onto `root`, else null. */
export function carriedRootAddressOf(root: Object3D, component: string): string | null {
  const id = root.userData?.[RV_CARRIED_ROOT_ID_KEY];
  return typeof id === 'string' && id.length > 0 && hasCarriedRootComponent(root, component) ? `#${id}` : null;
}

/** Allocation-free membership read; the key list remains runtime bake metadata. */
export function hasCarriedRootComponent(root: Object3D, component: string): boolean {
  const keys = root.userData?.[RV_CARRIED_ROOT_KEYS_KEY];
  return Array.isArray(keys) && keys.includes(component);
}

/**
 * Explicit content scope for a RobotIK carried from the asset root. Readers apply
 * field/value override provenance FIRST (node-identity rule 9), then this scope,
 * then their ordinary node-document read. A null referrer with this scope opens
 * this placement's content occurrence without changing the placement's own id.
 * No reference read allocates here; no child, name or path determines identity.
 */
export function robotReferenceScope(robotNode: Object3D): Object3D | null {
  return hasCarriedRootComponent(robotNode, 'RobotIK') ? robotNode : null;
}

/** Field/value override provenance wins over carried RobotIK content scope. */
export function storedReadOptions(
  node: Object3D | null | undefined,
  component: string | null | undefined,
  field: string,
  ref: unknown,
): ReferenceReadOptions | undefined {
  const context = (node && component ? fieldReferenceContext(node, component, field) : undefined)
    ?? referenceContextOf(node, ref);
  if (context) return { context };
  const scope = node && component === 'RobotIK' ? robotReferenceScope(node) : null;
  return scope ? { scope } : undefined;
}
