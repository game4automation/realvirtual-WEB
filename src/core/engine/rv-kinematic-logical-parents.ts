// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { referenceContextOf } from './rv-reference-context';
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { storedReferenceValue } from './rv-node-path-rewrite.mjs';

export type ParentOf = ((node: Object3D) => Object3D | null) & {
  /** Explicit links that failed to resolve, distinct from ordinary scene parents. */
  readonly unresolved?: ReadonlySet<Object3D>;
};

/** Injected capabilities only: this module never reaches a viewer or plugin. */
export interface LogicalParentSource {
  readonly registry: Pick<NodeRegistry, 'storedNode'> | null;
  readonly groups?: { get(name: string): { nodes: readonly unknown[] } | undefined } | null;
}

export interface LogicalParents extends Map<Object3D, Object3D> {
  readonly unresolved: Set<Object3D>;
  /** A cycle refuses rig derivation; accepted overrides remain safe for display. */
  failure: string | null;
}

/**
 * Read the parenting that prepare would apply with world-preserving attach().
 * No node, transform, reference or source metadata is written (bake rules 2/8).
 * Stored paths and addresses both go through storedNode (identity rules 1/4).
 */
export function logicalParents(root: Object3D, source: LogicalParentSource): LogicalParents {
  const overrides = Object.assign(new Map<Object3D, Object3D>(), {
    failure: null as string | null, unresolved: new Set<Object3D>(),
  });
  const resolve = (node: Object3D, ref: unknown): Object3D | null => {
    const stored = storedReferenceValue(ref);
    if (stored === null) return null;
    const context = referenceContextOf(node, ref);
    return (context ? source.registry?.storedNode(node, stored, { context }) : source.registry?.storedNode(node, stored)) ?? null;
  };
  const groupName = (node: Object3D, data: Record<string, unknown>): string | null => {
    const name = data['GroupName'];
    if (typeof name !== 'string' || !name) return null;
    const prefix = resolve(node, data['GroupNamePrefix']);
    return prefix ? prefix.name + name : name;
  };
  const directives: Array<{ node: Object3D; data: Record<string, unknown> }> = [];
  const authoredGroups = new Map<string, { nodes: Object3D[] }>();
  root.traverse(node => {
    const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    if (!rv) return;
    for (const [key, data] of Object.entries(rv)) {
      if (!data || typeof data !== 'object') continue;
      if (key === 'Kinematic') directives.push({ node, data });
      if (!source.groups && data['_enabled'] !== false && /^Group(_\d+)?$/.test(key)) {
        const name = groupName(node, data);
        if (!name) continue;
        let group = authoredGroups.get(name);
        if (!group) authoredGroups.set(name, group = { nodes: [] });
        group.nodes.push(node);
      }
    }
  });
  const parentOf: ParentOf = node => overrides.get(node) ?? node.parent;
  const ancestors = (node: Object3D): Set<Object3D> => {
    const seen = new Set<Object3D>([node]);
    for (let p = parentOf(node); p; p = parentOf(p)) {
      if (seen.has(p)) throw new Error('Kinematic logical hierarchy contains a cycle.');
      seen.add(p);
    }
    return seen;
  };
  const assign = (node: Object3D, parent: Object3D): void => {
    if (node === parent || ancestors(parent).has(node)) {
      throw new Error(`Kinematic logical parenting "${node.name}" -> "${parent.name}" would create a cycle.`);
    }
    overrides.set(node, parent);
  };
  try {
    for (const { node, data } of directives) {
      if (data['IntegrateGroupEnable'] !== true) continue;
      const name = groupName(node, data);
      const members = name ? (source.groups ?? authoredGroups).get(name)?.nodes : undefined;
      if (!members) continue;
      const memberSet = new Set(members);
      for (const value of members) {
        const member = value as Object3D;
        if (!member?.isObject3D || member === node) continue;
        if (data['SimplifyHierarchy'] === true && !(member as { isMesh?: boolean }).isMesh) continue;
        const above = ancestors(member);
        above.delete(member);
        if ([...above].some(p => memberSet.has(p))) continue;
        // The check sees overrides from all earlier directives, including groups.
        assign(member, node);
      }
    }
    for (const { node, data } of directives) {
      if (data['KinematicParentEnable'] !== true) continue;
      const parent = resolve(node, data['Parent']);
      if (parent) assign(node, parent);
      else if (storedReferenceValue(data['Parent']) !== null) overrides.unresolved.add(node);
    }
  } catch (error) {
    overrides.failure = error instanceof Error ? error.message : String(error);
  }
  return overrides;
}

/** A failed logical hierarchy is a refusal for every rig consumer. */
export function logicalParentOf(root: Object3D, source: LogicalParentSource): ParentOf {
  const overrides = logicalParents(root, source);
  const parentOf: ParentOf = node => {
    if (overrides.failure) throw new Error(overrides.failure);
    return overrides.get(node) ?? node.parent;
  };
  return Object.assign(parentOf, { unresolved: overrides.unresolved });
}

// The loader records authoring mode for components added later by edit/undo.
// Recompute overrides from current extras on each derivation, never cache them.
const authoringRoots = new WeakMap<NodeRegistry, Object3D>();

export function registerAuthoringKinematicRoot(registry: NodeRegistry, root: Object3D): void {
  const existing = authoringRoots.get(registry);
  for (let node: Object3D | null = root; node; node = node.parent) {
    if (node === existing) return;
  }
  authoringRoots.set(registry, root);
}

export function parentOfForRegistry(
  registry: NodeRegistry,
  groups?: LogicalParentSource['groups'],
): ParentOf {
  const root = authoringRoots.get(registry);
  return root ? logicalParentOf(root, { registry, groups }) : node => node.parent;
}
