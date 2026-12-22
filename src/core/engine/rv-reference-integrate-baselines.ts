// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Fresh archives describe the FINAL component values, including references
 * rewritten by the marker. Older archives and every Binding remain opaque. */
import { Matrix4, Object3D } from 'three';
import { integratedNodeFingerprint } from './rv-reference-integrate';
import { deriveLevelIds, integrationSourceAddress, type IntegrateContext } from './rv-reference-integrate-map';
import { encodeBaseline } from './rv-integrated-reference';
import type { StoredReferenceDocument } from './rv-stored-reference-sites';

interface JsonNode {
  extras?: { realvirtual?: Record<string, unknown> }; children?: number[];
  matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[];
}
export function finaliseIntegrationBaselines(document: StoredReferenceDocument, contexts: readonly IntegrateContext[], changedNodeIds: ReadonlySet<string>): void {
  const nodes = (document.nodes ?? []) as JsonNode[];
  const byId = new Map<string, number>(); const parents = new Map<number, number>();
  nodes.forEach((node, index) => {
    const id = node.extras?.realvirtual?.NodeId; if (typeof id === 'string') byId.set(id, index);
    for (const child of node.children ?? []) parents.set(child, index);
  });
  const fingerprintNode = (index: number): Object3D => {
    const json = nodes[index]; const node = new Object3D(); node.userData.realvirtual = json.extras?.realvirtual ?? {};
    if (json.matrix) new Matrix4().fromArray(json.matrix).decompose(node.position, node.quaternion, node.scale);
    else {
      if (json.translation) node.position.fromArray(json.translation);
      if (json.rotation) node.quaternion.fromArray(json.rotation);
      if (json.scale) node.scale.fromArray(json.scale);
    }
    return node;
  };
  const finish = (context: IntegrateContext): void => {
    const ids = deriveLevelIds(context.placementId, context.content);
    const sourceByDerived = new Map([...ids].map(([source, derived]) => [derived, source]));
    const toSource = integrationSourceAddress(context);
    // Inner fresh baselines precede the outer one, just as in integrateReferenceNode.
    if (context.recursive) for (const [sourceId, level] of Object.entries(context.content.inner ?? {})) if (level) {
      finish({ placementId: ids.get(sourceId)!, recursive: true, content: level });
    }
    // Export alone is not an edit. Preserve the loaded-node baseline byte for byte
    // unless this level owns a node whose stored references actually changed.
    if (![...ids.values()].some(id => changedNodeIds.has(id))) return;
    const owner = nodes[byId.get(context.placementId)!]?.extras?.realvirtual;
    const archive = owner?.IntegratedReference as Record<string, unknown> | undefined;
    if (!archive) throw new Error(`The fresh integration archive ${context.placementId} is missing.`);
    archive.Baseline = encodeBaseline(context.content.sourceIds.map(sourceId => {
      const index = byId.get(ids.get(sourceId)!)!;
      const mergedRoot = context.content.rootMergesWithPlacement && sourceId === context.content.contentRootSourceId;
      const parentIndex = parents.get(index);
      const parentId = parentIndex === undefined ? undefined : nodes[parentIndex].extras?.realvirtual?.NodeId;
      const parentSourceId = mergedRoot || typeof parentId !== 'string' ? null : sourceByDerived.get(parentId) ?? null;
      return integratedNodeFingerprint(fingerprintNode(index), parentSourceId, mergedRoot, toSource);
    }));
  };
  contexts.forEach(finish);
}
