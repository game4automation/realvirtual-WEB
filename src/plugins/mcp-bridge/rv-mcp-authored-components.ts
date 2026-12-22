// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-authored-components — the AUTHORED side of `web_component_get`,
 * `web_component_get_all` and `web_component_list`.
 *
 * Those tools read constructed component instances from the NodeRegistry. A
 * component that is authored on a node but never constructed was invisible to
 * them, although the hierarchy panel and `web_node_tree` badge it from the
 * node's extras. That is the normal case in the asset editor (it constructs no
 * behaviour components: even a `Drive` read "not found") and for components
 * whose runtime is loaded only on demand (the DES material-flow blocks such as
 * `Storage`, e.g. on a parametric family's generated `Lagerplaetze` node,
 * 2026-11-20). These helpers answer from `userData.realvirtual[type]` — the
 * same source as the tree — and the tools mark such an answer
 * `source: "authored"`: the values are the stored field values (Unity
 * convention and units, as authored), not the live state of a running instance.
 */

import type { Object3D } from 'three';
import type { NodeRegistry } from '../../core/engine/rv-node-registry';
import { getCapabilities } from '../../core/engine/rv-component-registry';
import { extractComponentTypes } from '../../core/hmi/rv-inspector-helpers';

function extrasOf(node: Object3D): Record<string, unknown> | undefined {
  const rv = (node.userData as Record<string, unknown> | undefined)?.realvirtual;
  return rv && typeof rv === 'object' && !Array.isArray(rv) ? rv as Record<string, unknown> : undefined;
}

/** The authored fields of `type` on `node`, or null when the node does not carry it. */
export function authoredComponent(node: Object3D, type: string): Record<string, unknown> | null {
  const data = extrasOf(node)?.[type];
  return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
}

/**
 * Every authored component type on `node`. Internal keys (`_…`) and types whose
 * capabilities say `ui.hidden` are dropped; a type whose runtime is not loaded
 * (unknown to the registry right now, e.g. DES `Storage` before the DES chunk)
 * is KEPT — the inspector hides it, but an agent asking what a node carries
 * must still see it.
 */
export function authoredComponentTypes(node: Object3D): string[] {
  return extractComponentTypes(extrasOf(node), { filterHidden: false })
    .filter(type => !type.startsWith('_') && !getCapabilities(type).ui.hidden);
}

/**
 * Every registry-addressable node under `root` that carries an authored `type`,
 * in scene order. Nodes without a registry path (runtime overlays, chunks) are
 * skipped — the tools hand out only paths a later call can resolve.
 */
export function listAuthoredComponents(
  root: Object3D,
  reg: NodeRegistry,
  type: string,
): Array<{ path: string; fields: Record<string, unknown> }> {
  const out: Array<{ path: string; fields: Record<string, unknown> }> = [];
  root.traverse((node) => {
    const fields = authoredComponent(node, type);
    if (!fields) return;
    const path = reg.getPathForNode(node);
    if (path) out.push({ path, fields });
  });
  return out;
}
