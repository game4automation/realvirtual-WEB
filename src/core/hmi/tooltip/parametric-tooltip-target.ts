// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RVViewer } from '../../rv-viewer';
import { getNodeId, parseNodeAddress } from '../../engine/rv-node-id';
import { parseParametricComponent } from '../../engine/rv-parametric-component';
import { getActiveEditTarget } from '../rv-edit-target';
import { getActiveAssetContext } from '../../editor/active-asset-store';

const documents = new WeakMap<object, number>();
let sequence = 0;
export function parametricDocument(viewer: RVViewer): object {
  const asset = getActiveAssetContext();
  return (asset?.viewer === viewer ? asset.doc : null)
    ?? getActiveEditTarget().documentKey ?? viewer.currentModelRoot ?? viewer;
}

/** Consumes the central pick's owner, including a placement containing families.
 * Nested placements own their families, as in familiesOfPlacement(). */
export function resolveParametricFamily(node: Object3D | null): {
  root: Object3D; moreFamilies: number; isChild: boolean;
} | null {
  for (let n = node; n; n = n.parent) {
    if (parseParametricComponent(n.userData.realvirtual?.ParametricComponent).ok) {
      return { root: n, moreFamilies: 0, isChild: n !== node };
    }
  }
  if (!node) return null;
  const families: Object3D[] = [];
  const visit = (n: Object3D): void => {
    if (n !== node && n.userData._layoutNestedOf !== undefined) return;
    const pc = n.userData.realvirtual?.ParametricComponent;
    if (pc && getNodeId(n) && parseParametricComponent(pc).ok) families.push(n);
    for (const child of n.children) visit(child);
  };
  visit(node);
  return families.length ? { root: families[0], moreFamilies: families.length - 1, isChild: false } : null;
}

export function parametricFamilyOf(node: Object3D | null): Object3D | null {
  return resolveParametricFamily(node)?.root ?? null;
}

export function resolveParametricAddress(viewer: RVViewer, address: string): Object3D | null {
  const { occurrence, nodeId } = parseNodeAddress(address);
  return viewer.registry?.getNodeByAddress(nodeId, occurrence) ?? null;
}

export function parametricTarget(viewer: RVViewer, node: Object3D) {
  const address = viewer.registry?.getAddressForNode(node);
  if (!address) return null;
  const document = parametricDocument(viewer);
  let documentId = documents.get(document);
  if (documentId === undefined) { documentId = ++sequence; documents.set(document, documentId); }
  const session = viewer.currentModelRoot ?? viewer;
  let sessionId = documents.get(session);
  if (sessionId === undefined) { sessionId = ++sequence; documents.set(session, sessionId); }
  return { address, document, session, key: JSON.stringify([documentId, sessionId, address, 'ParametricComponent']) };
}

/** Display only; occurrence addresses remain the identity. */
export function parametricPlacementTitle(viewer: RVViewer, node: Object3D): string {
  const planner = viewer.getPlugin?.('layout-planner') as { findPlacedAncestor?(node: Object3D): { root: Object3D } | null } | undefined;
  const placement = planner?.findPlacedAncestor?.(node);
  if (placement) return placement.root.name;
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (typeof n.userData._layoutId === 'string') return n.name;
  }
  return node.name;
}
