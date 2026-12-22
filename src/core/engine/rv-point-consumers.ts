// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVIKPath } from './rv-ik-path';
import { ikPointBindingConsumers } from './rv-ik-point-binding';
import { resolveIKPathTarget } from './rv-ik-path-target';

/** Stored references are read in their storing occurrence, never matched by display name. */
export function pointReferenceNode(registry: NodeRegistry, owner: Object3D, ref: unknown): Object3D | null {
  return resolveIKPathTarget(registry, owner, ref)?.node ?? null;
}

/** Cold query: only the IKPath inventory is scanned, no scene traversal or cached second truth. */
export function pointConsumers(registry: NodeRegistry, node: Object3D, actingPath?: Object3D) {
  const paths: RVIKPath[] = [];
  for (const { instance: path } of registry.getAll<RVIKPath>('IKPath')) {
    if (path.node === actingPath) continue;
    const refs = path.node.userData.realvirtual?.IKPath?.Path;
    if (Array.isArray(refs) && refs.some(ref => pointReferenceNode(registry, path.node, ref) === node)) paths.push(path);
  }
  return { paths, variables: ikPointBindingConsumers(registry, node) };
}

export interface PointDeleteOptions { force?: boolean; actingPath?: Object3D }
export interface PointPathEdit { node: Object3D; prev: unknown[]; value: unknown[] }
/** A leaf point can be reconstructed completely by the scene removeNode inverse. */
export function isRemovablePointLeaf(node: Object3D): boolean {
  if (!node.userData.realvirtual?.IKTarget || node.children.length || (node as Object3D & { isMesh?: boolean }).isMesh) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.userData.realvirtual?.AssetReference || parent.userData._layoutId) return false;
  }
  return true;
}
/** One shared gate for direct point deletes and deletes of an ancestor/placement. */
export function pointDeletePlan(registry: NodeRegistry, roots: readonly Object3D[], options: PointDeleteOptions = {}) {
  const inside = (node: Object3D) => {
    for (let n: Object3D | null = node; n; n = n.parent) if (roots.includes(n)) return true;
    return false;
  };
  const points = new Set<Object3D>();
  for (const root of roots) root.traverse(node => { if (node.userData.realvirtual?.IKTarget) points.add(node); });
  const reasons: string[] = [];
  for (const point of points) {
    const consumers = pointConsumers(registry, point, options.actingPath);
    const names = consumers.paths.filter(path => !inside(path.node)).map(path => `path '${path.node.name}'`);
    for (const variable of consumers.variables) names.push(`ST variable '${variable || '(empty)'}'`);
    if (names.length) reasons.push(`Point '${point.name}' is used by ${names.join(' and ')}.`);
  }
  const reason = reasons.length ? `${reasons.join(' ')} Remove it from those first, or delete with force.` : undefined;
  const edits: PointPathEdit[] = [];
  if (points.size) for (const { instance: path } of registry.getAll<RVIKPath>('IKPath')) {
    if (inside(path.node)) continue;
    const refs = path.node.userData.realvirtual?.IKPath?.Path;
    if (!Array.isArray(refs)) continue;
    const value = refs.filter(ref => !points.has(pointReferenceNode(registry, path.node, ref)!));
    if (value.length !== refs.length) edits.push({ node: path.node, prev: refs, value });
  }
  return { reason: options.force === true ? undefined : reason, consumersReason: reason, edits };
}
