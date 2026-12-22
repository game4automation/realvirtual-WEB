// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry, ReferenceReadOptions, StoredRead, StoredReferenceLike } from './rv-node-registry';
import { storedReadOptions } from './rv-carried-root-keys';
import { clearProblemsWhere, reportProblem } from '../hmi/problems-store';
import type { RVIKTarget } from './rv-ik-target';
import { isComponentReference as isRef } from './rv-node-path-rewrite.mjs';

/** The shared resolved-target predicate for runtime targets and inspector numbering. */
export function resolveIKPathTarget(registry: NodeRegistry, owner: Object3D, ref: unknown): RVIKTarget | null {
  return isRef(ref) ? resolveComp<RVIKTarget>(registry, 'IKTarget', ref, owner, 'IKPath', 'Path') : null;
}

function referencePrefix(registry: NodeRegistry, node: Object3D, component: string, field: string): string {
  const owner = registry.getAddressForNode(node) ?? registry.getPathForNode(node) ?? node.name;
  return `robot-reference:${owner}:${component}.${field}:`;
}

/** Clear once per field read, before iterating an array so sibling errors survive. */
export function clearRobotReferenceProblems(registry: NodeRegistry, node: Object3D, component: string, field: string): void {
  clearProblemsWhere(p => p.code === 'robot-reference-path' && p.id.startsWith(referencePrefix(registry, node, component, field)));
}

/** The file that stores a value owns its address space. An outer override wins
 * over a carried component, which in turn belongs to the placed file. */
export function readRobotReference(registry: NodeRegistry, node: Object3D, component: string,
  field: string, ref: StoredReferenceLike, options: ReferenceReadOptions | undefined = storedReadOptions(node, component, field, ref)): StoredRead {
  const owner = options?.scope ? null : node;
  const read = registry.readStoredRef(owner, ref, options);
  if (read.status !== 'legacy') return read;

  // Ordinary Unity paths already have the decode index's exact verdict above.
  // A file decoded without migration can still supply an exact authored path.
  const occurrence = options?.context?.occurrence ?? (options?.scope
    ? registry.contentOccurrenceOf(node) : registry.docOccurrenceOf(node));
  const identity = occurrence === null ? null : registry.identityOfOccurrence(occurrence);
  if (occurrence !== null && identity && identity.idVersion === undefined && read.reason !== 'web-written') {
    const migrated = identity.migratePath(read.path);
    if (migrated.address && identity.authoredPathOf(migrated.address.slice(1)) === read.path) {
      return registry.readStoredRef(owner, { address: migrated.address }, options);
    }
    return { status: 'unresolved', reason: migrated.reason ?? 'missing', path: read.path };
  }
  const nodePath = registry.getPathForNode(node) ?? node.name;
  reportProblem({ id: referencePrefix(registry, node, component, field) + read.path,
    code: 'robot-reference-path', severity: 'error', nodePath, title: 'Invalid robot reference',
    detail: `${component}.${field} contains the path "${read.path}". Select the target again to store its address.` });
  return { status: 'unresolved', reason: 'missing', path: read.path };
}

export function storedRobotNode(registry: NodeRegistry, node: Object3D, component: string, field: string,
  ref: StoredReferenceLike, options?: ReferenceReadOptions): Object3D | null {
  const read = readRobotReference(registry, node, component, field, ref, options);
  return read.status === 'resolved' ? read.node : null;
}

export function resolveComp<T extends { node: Object3D }>(registry: NodeRegistry, type: string, ref: StoredReferenceLike,
  referrer: Object3D, component: string, field: string): T | null {
  const node = storedRobotNode(registry, referrer, component, field, ref);
  const instance = node && registry.componentOn<T>(node, type);
  return instance?.node === node ? instance : null;
}

