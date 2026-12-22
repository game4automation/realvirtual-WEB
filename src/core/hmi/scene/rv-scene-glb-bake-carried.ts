// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { BakeResolver } from './rv-scene-glb-bake';
import type { UnsetFieldEntry } from './rv-scene-edits';
import { isPlainObject, type GltfNode } from './rv-scene-glb-bake-sockets';
import { isUnsafeObjectKey } from '../../engine/rv-safe-keys';
import { canonicalizeAssetOverridesIn, overrideAddressOf, RV_ASSET_OVERRIDES_KEY } from '../../engine/rv-asset-reference';

/**
 * plan-2580: split a placement root's patch into its own components and the carried
 * ones (by override address), or null when nothing in it was carried.
 */
export function routeCarriedRootComponents(
  nodePath: string,
  patch: Record<string, Record<string, unknown>>,
  resolver: BakeResolver,
): { own: Record<string, Record<string, unknown>>; routed: Record<string, Record<string, Record<string, unknown>>> } | null {
  if (!resolver.carriedRootAddress) return null;
  let out: { own: Record<string, Record<string, unknown>>; routed: Record<string, Record<string, Record<string, unknown>>> } | null = null;
  for (const [componentType, fields] of Object.entries(patch)) {
    const address = resolver.carriedRootAddress(nodePath, componentType);
    if (!address || isUnsafeObjectKey(address)) continue;
    out ??= { own: { ...patch }, routed: {} };
    delete out.own[componentType];
    (out.routed[address] ??= {})[componentType] = fields;
  }
  return out;
}

/**
 * plan-2580: a field whose last op is an `unsetField` leaves the override record the
 * base file stores for placed content (the Inspector's Revert, `setHomeJoints([])`) —
 * the live executor removed it from the same record (`writeOverride(…, undefined)`).
 * Empty containers are pruned like `writeOverride` does. Own-file nodes are untouched;
 * an entry whose node is gone (removed with its placement) is skipped.
 */
export function removeUnsetOverrideFields(
  gltfNodes: GltfNode[],
  unsets: readonly UnsetFieldEntry[] | undefined,
  resolver: BakeResolver,
): number {
  let removed = 0;
  for (const { nodePath, componentType, fieldName } of unsets ?? []) {
    const location = resolver.locate(nodePath);
    if (!location) continue;
    let index: number;
    let address: string | null;
    if (location.kind === 'root') {
      index = location.index;
      address = resolver.carriedRootAddress?.(nodePath, componentType) ?? null;
    } else {
      const owner = resolver.locate(location.referenceNodePath);
      if (!owner || owner.kind !== 'root') continue;
      index = owner.index;
      address = (location.address ?? overrideAddressOf(location.nodeId));
    }
    const rv = address ? gltfNodes[index]?.extras?.realvirtual as Record<string, unknown> | undefined : undefined;
    if (!rv || !address || !Object.hasOwn(rv, RV_ASSET_OVERRIDES_KEY)) continue;
    canonicalizeAssetOverridesIn(rv);
    const overrides = rv[RV_ASSET_OVERRIDES_KEY];
    if (!isPlainObject(overrides) || !isPlainObject(overrides.byAddress)) continue;
    const storedPatch = Object.hasOwn(overrides.byAddress, address) ? overrides.byAddress[address] : undefined;
    const storedFields = isPlainObject(storedPatch) && Object.hasOwn(storedPatch, componentType) ? storedPatch[componentType] : undefined;
    if (!isPlainObject(storedFields) || !Object.hasOwn(storedFields, fieldName)) continue;
    // Copy along the path: the record may share objects with an op value of the log
    // (an own `AssetOverrides.byAddress` write), which must never change here.
    const fields = { ...storedFields };
    delete fields[fieldName];
    const patch: Record<string, unknown> = { ...(storedPatch as Record<string, unknown>) };
    if (Object.keys(fields).length === 0) delete patch[componentType];
    else patch[componentType] = fields;
    const byAddress: Record<string, unknown> = { ...overrides.byAddress };
    if (Object.keys(patch).length === 0) delete byAddress[address];
    else byAddress[address] = patch;
    if (Object.keys(byAddress).length === 0 && Object.keys(overrides).length === 1) delete rv[RV_ASSET_OVERRIDES_KEY];
    else rv[RV_ASSET_OVERRIDES_KEY] = { ...overrides, byAddress };
    removed++;
  }
  return removed;
}

