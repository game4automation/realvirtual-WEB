// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry, ReferenceReadOptions } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import { clearRobotReferenceProblems, readRobotReference } from './rv-ik-path-target';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import { getAssetReference } from './rv-asset-reference';
import { hasCarriedRootComponent, storedReadOptions } from './rv-carried-root-keys';
import { RV_PLACEMENT_DISABLED_KEY } from './rv-authored-keys';
import { isMissingReferencePlaceholder } from './rv-missing-reference-placeholder';

export type RobotOrMountResolution =
  | { state: 'robot'; robot: RVRobotIK }
  | { state: 'pending' } | { state: 'missing' }
  | { state: 'ambiguous'; count: number } | { state: 'disabled' };

/** The reference's owner and field, including carried-root and override provenance. */
export interface RobotMountContext {
  node: Object3D;
  component: string;
  field: string;
  options?: ReferenceReadOptions;
}

function disabled(node: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (n.userData[RV_PLACEMENT_DISABLED_KEY] === true || getAssetReference(n)?.enabled === false) return true;
  }
  return false;
}

/** Resolve the stored relation once; names and paths never select a mount's robot.
 * No cache, model writes, solver activation or per-frame work. Nested content must
 * finish loading before uniqueness can be established (node-identity 4/5/8/14). */
export function resolveRobotOrMount(registry: NodeRegistry, ref: unknown, context: RobotMountContext): RobotOrMountResolution {
  const { node, component, field } = context;
  clearRobotReferenceProblems(registry, node, component, field);
  if (!isComponentReference(ref)) return { state: 'missing' };
  const options = context.options ?? storedReadOptions(node, component, field, ref)
    ?? (hasCarriedRootComponent(node, component) ? { scope: node } : undefined);
  const read = readRobotReference(registry, node, component, field, ref, options);
  if (read.status === 'pending') return { state: disabled(read.blocking) ? 'disabled' : 'pending' };
  if (read.status !== 'resolved') return { state: 'missing' };
  const target = read.node;
  if (disabled(target)) return { state: 'disabled' };
  if (ref.componentType !== 'AssetSocket') {
    const robot = registry.componentOn<RVRobotIK>(target, 'RobotIK');
    if (robot) return { state: 'robot', robot };
    // A reference node can exist before its carried RobotIK has arrived.
    const asset = getAssetReference(target);
    if (asset && !asset.embedded && !target.children.some(isMissingReferencePlaceholder)) {
      const occurrence = registry.contentOccurrenceOf(target);
      if (!occurrence || !registry.hasOccurrence(occurrence)) return { state: 'pending' };
    }
    return { state: 'missing' };
  }
  if (!target.userData.realvirtual?.AssetSocket) return { state: 'missing' };
  if (!getAssetReference(target)) return { state: 'missing' };
  const occurrence = registry.contentOccurrenceOf(target);
  if (!occurrence || !registry.hasOccurrence(occurrence)) {
    return { state: target.children.some(isMissingReferencePlaceholder) ? 'missing' : 'pending' };
  }
  let pending = false, inactive = false;
  const robots = new Set<RVRobotIK>();
  const walk = (current: Object3D): void => {
    if (current !== target && disabled(current)) { inactive = true; return; }
    if (isMissingReferencePlaceholder(current)) return;
    const content = getAssetReference(current);
    if (current !== target && content && content.embedded !== true) {
      const nested = registry.contentOccurrenceOf(current);
      if (!nested || !registry.hasOccurrence(nested)) {
        if (!current.children.some(isMissingReferencePlaceholder)) pending = true;
        return;
      }
    }
    // A carried root IS part of the socket content. An authored RobotIK on
    // the socket itself is not. Descendants must belong to registered content.
    const ownOccurrence = registry.docOccurrenceOf(current);
    if ((current === target && hasCarriedRootComponent(current, 'RobotIK'))
        || (current !== target && ownOccurrence !== null
          && (ownOccurrence === occurrence || ownOccurrence.startsWith(occurrence + '/')))) {
      const robot = registry.componentOn<RVRobotIK>(current, 'RobotIK');
      if (robot) robots.add(robot);
      else if (current.userData.realvirtual?.RobotIK) pending = true;
    }
    for (const child of current.children) walk(child);
  };
  walk(target);
  if (robots.size > 1) return { state: 'ambiguous', count: robots.size };
  if (pending) return { state: 'pending' };
  const robot = robots.values().next().value;
  return robot ? { state: 'robot', robot } : { state: inactive ? 'disabled' : 'missing' };
}
