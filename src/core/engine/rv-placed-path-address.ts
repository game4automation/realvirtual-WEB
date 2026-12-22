// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only admission for the explicit Store as address action (plan-2678).
 * Class A: the load audit needs this before a command can be offered. No live
 * path/name lookup and no edits: every boundary is proved by its file identity.
 */
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { ReferenceResolutionContext } from './rv-reference-context';
import { childOccurrence, fullNodeAddress, parseNodeAddress } from './rv-node-id';
import { relativeAddress } from './rv-reference-writer';
import { getAssetReference } from './rv-asset-reference';

export type PlacedPathRegistry = Pick<NodeRegistry,
  'docOccurrenceOf' | 'identityOfOccurrence' | 'getNodeByAddress' | 'isReferenceNode'>;
export type PlacedPathAddressResult = { address: string; node: Object3D }
  | { reason: 'no-exact-node' | 'ambiguous' | 'not-materialised' | 'disabled' };

export function exactPlacedAddress(
  registry: Partial<PlacedPathRegistry>, referrer: Object3D, written: string,
  context?: ReferenceResolutionContext,
): PlacedPathAddressResult {
  const docOcc = context?.occurrence ?? registry.docOccurrenceOf?.(referrer);
  if (docOcc == null || !registry.identityOfOccurrence || !registry.getNodeByAddress || !registry.isReferenceNode) {
    return { reason: 'no-exact-node' };
  }
  const path = written.trim().replace(/^\/+/, '');
  if (!path || path.endsWith('/')) return { reason: 'no-exact-node' };

  const descend = (occurrence: string, remaining: string, crossed: boolean): PlacedPathAddressResult => {
    const identity = registry.identityOfOccurrence!(occurrence);
    if (!identity) return { reason: 'not-materialised' };
    if (crossed) {
      const target = identity.migratePath(remaining);
      if (target.reason === 'ambiguous') return { reason: 'ambiguous' };
      if (target.address) {
        const { nodeId } = parseNodeAddress(target.address);
        const node = registry.getNodeByAddress!(nodeId, occurrence);
        if (!node) return { reason: 'not-materialised' };
        const address = relativeAddress(docOcc, fullNodeAddress(occurrence, nodeId));
        return address ? { address, node } : { reason: 'no-exact-node' };
      }
    }
    const segments = remaining.split('/');
    for (let i = segments.length - 1; i >= 1; i--) {
      const prefix = segments.slice(0, i).join('/');
      const placement = identity.migratePath(prefix);
      if (placement.reason === 'ambiguous') return { reason: 'ambiguous' };
      if (!placement.address) continue;
      const { nodeId } = parseNodeAddress(placement.address);
      if (!crossed) {
        // The layout prefix must be written under the model root. migratePath's
        // content-root stage would also accept Cell_1; that spelling is excluded.
        if (placement.via.endsWith('-content-root')) continue;
        const authored = identity.authoredPathOf(nodeId);
        // Only the file's exact glTF scene name may precede the authored path.
        // Migration also strips content-root names; those are not scene prefixes.
        // Keep the depth check to exclude its nested content-root shortcut too.
        if (placement.via.endsWith('-root-stripped')
          && (segments[0] !== identity.sceneName || authored === undefined || i !== authored.split('/').length + 1)) continue;
      }
      const node = registry.getNodeByAddress!(nodeId, occurrence);
      if (!node) return { reason: 'not-materialised' };
      if (!registry.isReferenceNode!(node)) continue;
      if (getAssetReference(node)?.enabled === false) return { reason: 'disabled' };
      return descend(childOccurrence(occurrence, nodeId), segments.slice(i).join('/'), true);
    }
    return { reason: 'no-exact-node' };
  };
  return descend(docOcc, path, false);
}
