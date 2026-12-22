// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { RvAssetOp } from '../ops/rv-unified-ops';
import type { PlaceReferenceOp } from './rv-asset-ops';
import { guardReferenceOp, ReferenceGuardError } from '../ops/rv-reference-guard';
import { outermostReference } from '../engine/rv-reference-scope';
import { getAssetReference, setAssetReference } from '../engine/rv-asset-reference';
import { socketParentRefusal } from './rv-socket-leaf-guard';
import { identityIdOf } from '../engine/rv-decode-identity';

/** plan-2730 B2: delete parks instances alive for undo. Only discarding
 * the trash releases them, including placements below a deleted parent
 * and instances materialised by the loader. Use the one teardown path,
 * innermost first; never dispose shared baked geometry here (rule 11). */
export function releaseTrashedReferenceContent(viewer: RVViewer, node: Object3D): void {
  const known = new Set([
    ...(viewer.bakeRegistry?.instanceRootsUnder(node) ?? []),
    ...(viewer.placements?.placementEntries?.() ?? []).map(entry => entry.node),
  ]);
  const roots: Object3D[] = [];
  // Disabled and failed references have recipes/placeholders but no bake instance.
  // Capture them before tearing down an enclosing instance removes its children.
  node.traverse(child => { if (known.has(child) || getAssetReference(child)) roots.push(child); });
  for (const root of roots.reverse()) {
    viewer.placements?.removeSocketContent(root);
  }
  // The reference teardown retains/re-indexes its host node for ordinary
  // socket edits. A discarded subtree must retain no such registrations.
  viewer.registry?.unregisterSubtree(node);
}

/** A detach also removed the content occurrences. The instances themselves
 * stayed alive for undo: restore their address books, outermost first so
 * a nested reference gets its own address before its content is indexed. */
export function restoreReferenceContentAddresses(viewer: RVViewer, node: Object3D): void {
  for (const root of (viewer.bakeRegistry?.instanceRootsUnder(node) ?? []).reverse()) {
    const instance = viewer.placements.instanceOf(root)!;
    const occurrence = viewer.registry?.contentOccurrenceOf(root);
    if (occurrence == null) continue;
    viewer.registry!.registerOccurrence(root, occurrence, {
      identity: instance.baked.identity,
      contentRootId: identityIdOf(instance.baked.template),
    });
    viewer.registry!.registerScopeNames(root, [instance.baked.template.name]);
  }
}

/** Replay bypasses AssetDocument.applyOp. Check the entire composite before any
 * child writes, including an absent destination's existing parent (B1). */
export function assertReferenceCreation(viewer: RVViewer, op: RvAssetOp): void {
  if (op.kind === 'composite') {
    for (const child of op.ops) assertReferenceCreation(viewer, child as RvAssetOp);
  } else if (op.kind === 'placeReference') {
    const verdict = guardReferenceOp(op, path => {
      const node = path ? viewer.registry?.getNodeExact(path) : viewer.currentModelRoot;
      return node ? { node, reference: outermostReference(node, viewer.currentModelRoot) } : null;
    });
    if (!verdict.ok) throw new ReferenceGuardError(verdict);
  }
}

/** Atomic forward for an authored reference. Trash and identity remain owned by
 * AssetExecutorContext; placement content is owned solely by the instancer. */
export async function placeReferenceForward(
  viewer: RVViewer,
  op: PlaceReferenceOp,
  trash: ReadonlyMap<string, unknown>,
  restore: (key: string) => void,
  create: () => void,
): Promise<void> {
  assertReferenceCreation(viewer, op);
  const parentPath = op.nodePath.slice(0, Math.max(0, op.nodePath.lastIndexOf('/')));
  const parent = parentPath ? viewer.registry?.getNodeExact(parentPath) : viewer.currentModelRoot;
  if (!parent) throw new Error(`Reference parent "${parentPath}" not found`);
  const refusal = socketParentRefusal(parent, parentPath || parent.name);
  if (refusal) throw new Error(refusal);
  if (viewer.registry?.getNodeExact(op.nodePath)) throw new Error(`Reference destination "${op.nodePath}" already exists`);
  const key = `place:${op.id}`;
  if (trash.has(key)) restore(key);
  else create();
  const node = viewer.registry?.getNodeExact(op.nodePath);
  if (!node) throw new Error(`Reference node "${op.nodePath}" was not created`);
  try {
    setAssetReference(node, structuredClone(op.reference));
    await viewer.placements.reconcileSocket(node, { strict: true });
    // Authored placement marker (15a); the node name supplies the label (Q2).
    // Derive it from the op on every forward, including redo and draft/remote replay.
    node.userData.realvirtual.LayoutObject = { CatalogId: op.reference.assetId, Locked: false };
  } catch (error) {
    // The outer instance can be live before a nested reference fails (B3).
    // Release nested instances, registrations, bake ownership and socket state
    // by the same path as undo, before removing the authored node.
    viewer.placements.removeSocketContent(node);
    viewer.registry?.unregisterSubtree(node);
    viewer.instancePickIndex?.removeSubtree(node);
    node.removeFromParent();
    viewer.markRenderDirty();
    throw error;
  }
}

/** Undo releases placement content before parking the authored node for redo. */
export function placeReferenceInverse(
  viewer: RVViewer,
  op: PlaceReferenceOp,
  node: Object3D | null,
  detach: (key: string, nodePath: string) => void,
): void {
  if (node) viewer.placements.removeSocketContent(node);
  detach(`place:${op.id}`, op.nodePath);
}
