// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Fresh-load reconstruction used only by the awaited switch lifecycle. */
import type { Object3D } from 'three';
import type { DeferredPlacementEntry } from './rv-placement-instancer';
import { canIntegratePlacedContent, disposePlacedRoot, fallbackSubsystems, isPlacedChainGated,
  mergePlacedGroups, mergePlacedLogic, type PlacedRootDisposeHost } from './rv-placement-integrate';
import { initSubtree, disposeComponentsInSubtree } from './rv-scene-loader';
import { buildInitContext } from './rv-init-context';
import { NodeRegistry } from './rv-node-registry';
import { carriedRootKeysOf, RV_CARRIED_ROOT_KEYS_KEY } from './rv-bake-registry';
import { PLACEMENT_PENDING_KEY } from './rv-placement-enabled';
import { restoreAuthoredLayoutObject, RV_AUTHORED_LAYOUT_OBJECT_KEY, RV_LAYOUT_OBJECT_STAMP_KEY } from './rv-asset-reference';
import { getComponentInstances, removeComponentInstance } from './rv-component-registry';
import { refreshPlacementObservers } from '../params/rv-placement-observers';

/** Retire handles superseded by the normal load's second init as well as registered instances. */
function disposeSwitchComponents(registry: NodeRegistry, root: Object3D): Set<unknown> {
  const disposed = disposeComponentsInSubtree(registry, root);
  root.traverse(node => {
    for (const component of [...getComponentInstances(node)]) {
      if (!disposed.has(component)) {
        disposed.add(component);
        try { (component as { dispose?: () => void }).dispose?.(); }
        catch (error) { console.warn('[placement] superseded component dispose failed:', error); }
      }
      removeComponentInstance(node, component);
    }
  });
  return disposed;
}

function unseatSwitchRoot(viewer: PlacedRootDisposeHost, root: Object3D, announceRemoval = true): void {
  disposePlacedRoot(viewer, root, {
    announceRemoval, disposeComponents: disposeSwitchComponents,
    detach: node => {
      if (viewer.placements) viewer.placements.release(node);
      else viewer.bakeRegistry.releaseSubtree(node);
    },
  });
}

/**
 * Replace a switch root through the shared teardown, then reconstruct its
 * document extras with initSubtree, the same node init as the main document.
 * No root component survives. An enabled build follows with ordinary placement
 * integration; a disabled reference is already in its fresh-load state here.
 */
export function resetPlacementReference(viewer: PlacedRootDisposeHost, entry: DeferredPlacementEntry, enabled: boolean): void {
  const root = entry.node;
  refreshPlacementObservers(viewer, root);
  const path = viewer.registry?.getPathForNode(root) ?? NodeRegistry.computeNodePath(root);
  // Inner roots finish teardown before the containing asset loses their nodes.
  const roots = viewer.bakeRegistry.instanceRootsUnder(root);
  for (const node of roots) {
    if (node !== root) unseatSwitchRoot(viewer, node);
  }
  unseatSwitchRoot(viewer, root, roots.includes(root));
  // Switching reconstructs the document root, so only this path drops carried
  // asset extras. Ordinary BakeRegistry.release keeps its existing semantics.
  for (const key of carriedRootKeysOf(root)) delete root.userData.realvirtual?.[key];
  delete root.userData[RV_CARRIED_ROOT_KEYS_KEY];
  viewer.registry?.registerNode(path, root);
  viewer.registry?.registerNodeIdInParentDocument(root);
  if (enabled || !canIntegratePlacedContent(viewer)) return;
  // Use the same removal of runtime-only placement fields as document export.
  const authored = root.userData[RV_AUTHORED_LAYOUT_OBJECT_KEY];
  if (authored !== undefined && root.userData.realvirtual) {
    restoreAuthoredLayoutObject(root.userData.realvirtual, authored, root.userData[RV_LAYOUT_OBJECT_STAMP_KEY]);
  }
  const base = viewer.initContext?.() ?? buildInitContext({
    registry: viewer.registry!, signalStore: viewer.signalStore!, transportManager: viewer.transportManager!,
    scene: viewer.scene, ...fallbackSubsystems(viewer),
  });
  const occurrence = viewer.registry!.docOccurrenceOf(root);
  const componentRoot = occurrence === null ? root : viewer.registry!.rootOfOccurrence(occurrence) ?? root;
  // The reference root's authored logic belongs to its containing document,
  // not to the asset whose content was just removed. Nested documents retain
  // the same chain trust gate their ordinary placement integration uses.
  const owner = occurrence === null ? null : viewer.bakeRegistry.instanceOf(componentRoot);
  const assetGated = owner !== null && isPlacedChainGated(owner.chainState, owner.baked.signatureState,
    viewer.getSignatureState?.() ?? 'none', viewer.allowUntrustedLogic ?? false);
  const logicGated = assetGated || (viewer.logicRunState !== undefined && viewer.logicRunState !== 'active');
  // Fresh-load root components initialise under the deferred placement scope.
  // Supply the equivalent scope only during init; no pending build is queued.
  const pending = root.userData[PLACEMENT_PENDING_KEY];
  root.userData[PLACEMENT_PENDING_KEY] = true;
  let result: ReturnType<typeof initSubtree>;
  try {
    result = initSubtree(root, { ...base, componentRoot, logicGated });
  } finally {
    if (pending === undefined) delete root.userData[PLACEMENT_PENDING_KEY];
    else root.userData[PLACEMENT_PENDING_KEY] = pending;
  }
  if (result.deferredLogic) {
    if (assetGated && viewer.holdPlacementLogic) viewer.holdPlacementLogic(result.deferredLogic, root);
    else viewer.registerDeferredLogic(result.deferredLogic);
  }
  viewer.drives.push(...result.drives);
  if (viewer.ikPaths) {
    for (const { instance } of viewer.registry!.findAllInChildren<{ node: Object3D; fixedUpdate(dt: number): void }>(root, 'IKPath')) {
      viewer.ikPaths.push(instance);
    }
  }
  if (mergePlacedGroups(viewer, result.groups)) viewer.emit?.('groups-changed', { source: 'placement' });
  viewer.transportManager?.notifyTopologyChanged?.();
  // initSubtree constructs components, while LogicSteps enter through the same
  // merge as the final main-document load. Gated document logic joins on release.
  if (!logicGated) mergePlacedLogic(viewer, root);
}

