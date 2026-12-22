// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mu-authoring-rules - when a node may be made an MU in the editor (plan-2520 phase 5, D4).
 *
 * The two refusals mirror what the RUNTIME does with such a node, so the editor says "no" before
 * the part silently turns into nothing in the test run:
 * - a node inside a subtree that a Source references as its MU template is the Source's template
 *   (hidden, spawned from), never a pre-placed MU (`collectPreplacedMUNodes`, rv-preplaced-mus.ts);
 * - a pre-placed MU below a non-uniformly scaled parent is not simulated, because re-parenting it
 *   would shear it (`TransportManager`, plan-516, same `hasUniformWorldScale` rule).
 *
 * ONE function, called by the `editor.addComponent` command. Panel, inspector menu and MCP all go
 * through that command, so they show these exact texts (contract-commands-mcp 1/2).
 */

import type { Object3D } from 'three';
import type { NodeRegistry, StoredReferenceLike } from './rv-node-registry';
import { findByNameInSubtree } from './rv-traverse-utils';
import { storedRefString } from './rv-stored-ref-label';
import { hasUniformWorldScale } from './rv-mu-hold';

const SOURCE_KEY_RE = /^Source(_\d+)?$/;

/** Refusal text: the node is (inside) the MU template of a Source. */
export const mUnderSourceTemplateRefusal = (sourceName: string): string =>
  `Not available under a Source template: this part is part of the MU template of Source "${sourceName}", which the Source spawns as an MU`;

/** Refusal text: a non-uniformly scaled ancestor. */
export const MU_NON_UNIFORM_PARENT_REFUSAL = 'A non-uniformly scaled parent makes the part static: give the parent a uniform scale before making this part an MU';

/** The template node of one authored Source record, resolved like `RVSource` does (self when unset). */
function templateOf(sourceNode: Object3D, record: Record<string, unknown>, root: Object3D, registry: NodeRegistry | null | undefined): Object3D | null {
  const raw = record['ThisObjectAsMU'];
  const ref = raw && typeof raw === 'object'
    ? (storedRefString(sourceNode, raw) ?? '')
    : (typeof raw === 'string' ? raw : '');
  const nodeName = sourceNode.name;
  if (!ref || ref === nodeName || ref.endsWith('/' + nodeName)) return sourceNode;
  const legacy = (name: string): Object3D | null => findByNameInSubtree(root, name) ?? registry?.getNode(name) ?? null;
  if (!registry) return legacy(ref);
  return registry.storedNode(sourceNode, raw && typeof raw === 'object' ? raw as StoredReferenceLike : ref, { kind: 'name', legacy });
}

/** Name of the first Source whose MU template contains `node` (the node itself or an ancestor), else null. */
export function sourceTemplateOwnerOf(node: Object3D, root: Object3D | null, registry: NodeRegistry | null | undefined): string | null {
  if (!root) return null;
  const ancestors = new Set<Object3D>();
  for (let cur: Object3D | null = node; cur; cur = cur.parent) ancestors.add(cur);
  let owner: string | null = null;
  root.traverse((source) => {
    if (owner) return;
    const rv = source.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv || typeof rv !== 'object') return;
    for (const key of Object.keys(rv)) {
      if (!SOURCE_KEY_RE.test(key)) continue;
      const record = rv[key];
      if (!record || typeof record !== 'object') continue;
      const template = templateOf(source, record as Record<string, unknown>, root, registry);
      if (template && ancestors.has(template)) { owner = source.name; return; }
    }
  });
  return owner;
}

/** Why `node` cannot be made an MU, or null when it can. */
export function muAddRefusal(node: Object3D, root: Object3D | null, registry: NodeRegistry | null | undefined): string | null {
  const owner = sourceTemplateOwnerOf(node, root, registry);
  if (owner !== null) return mUnderSourceTemplateRefusal(owner);
  if (node.parent && !hasUniformWorldScale(node.parent)) return MU_NON_UNIFORM_PARENT_REFUSAL;
  return null;
}
