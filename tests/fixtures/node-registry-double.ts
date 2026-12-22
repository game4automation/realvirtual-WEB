// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The `viewer.registry` slice any fake viewer needs — the second incident of
 * the stale-double class, after `mode-manager-double.ts`.
 *
 * `RVViewer.registry` is a `NodeRegistry` constructed with the viewer, so a
 * double without it is not a smaller viewer — it is an impossible one. Four
 * suites (`rv-scene-store`, `rv-scene-transient`, `workspace-default-boot`,
 * `open-paths-characterization`) each carried the SAME two-member literal
 * inline:
 *
 *     registry: { getGltfNodeNames: () => [], getGltfNodeIndex: () => -1 }
 *
 * copied from one to the next. That literal was complete while only the bake
 * reached the registry. It stopped being complete when `SceneStore` grew an op
 * guard that resolves a path before it will accept a structural op:
 *
 *     const locate = (path: string) => viewer.registry?.getNode(path) ?? …
 *
 * The `?.` there guards a MISSING registry, not an incomplete one, so all four
 * suites went red at once with `viewer.registry?.getNode is not a function` —
 * far from any test that was about node lookup. Exactly the failure mode the
 * ModeManager double was built to end, in a second place.
 *
 * ## Why most members throw
 *
 * The measured surface is every `viewer.registry?.<member>` hit in this `src`
 * and the sibling private checkout's `src` — 29 members today, all of which
 * really are declared on `NodeRegistry`
 * (`tests/node-registry-double-surface.node.test.ts` enforces both halves).
 *
 * Lookup members are modelled; exact paths and references delegate to a real
 * registry seeded from `nodes` (or supplied with occurrence state). A
 * neutral stub for the rest is not protection: it would let a future test walk
 * a path the real registry never would — `registerNode`, `unregisterSubtree`
 * and `recomputePathsForSubtrees` all mutate real state and real path strings —
 * and stay green on an answer nobody authored. A throwing stub makes that path
 * loudly red and forces the behaviour to be modelled deliberately. The surface
 * invariant checks PRESENCE only and never invokes a member, so throwing stubs
 * satisfy it.
 */
import type { Object3D } from 'three';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';

function notModelled(member: string): never {
  throw new Error(
    `node-registry-double: ${member} is not modelled — model it deliberately (plan-900 A2)`,
  );
}

export interface NodeRegistryDoubleOptions {
  /** Real resolver backing exact paths and references; seed occurrences here. */
  registry?: NodeRegistry;
  /**
   * Paths the double resolves. Everything else answers `null`, which is what
   * the real `getNode()` does for an unknown path — so the op guard that
   * triggered this fixture takes its "no such node" branch rather than
   * throwing, and a test that wants a hit can seed one.
   */
  nodes?: Map<string, Object3D> | Record<string, Object3D>;
  /** What the bake resolves authored names against. Empty = resolve nothing. */
  gltfNodeNames?: string[];
}

export function nodeRegistryDouble(options: NodeRegistryDoubleOptions = {}) {
  const nodes = options.nodes instanceof Map
    ? options.nodes
    : new Map<string, Object3D>(Object.entries(options.nodes ?? {}));
  const gltfNodeNames = options.gltfNodeNames ?? [];
  const registry = options.registry ?? new NodeRegistry();
  for (const [path, node] of nodes) {
    registry.registerNode(path, node);
    registry.registerNodeId(node);
  }

  return {
    // ── Modelled lookups ──
    getNode: (path: string): Object3D | null => nodes.get(path) ?? null,
    get handMoveOwnershipRevision(): number { return registry.handMoveOwnershipRevision; },
    isScopeRoot: registry.isScopeRoot.bind(registry),
    getNodeExact: registry.getNodeExact.bind(registry),
    getNodeByAddress: registry.getNodeByAddress.bind(registry),
    getAddressForNode: registry.getAddressForNode.bind(registry),
    getPathForNode: registry.getPathForNode.bind(registry),
    docOccurrenceOf: registry.docOccurrenceOf.bind(registry),
    contentOccurrenceOf: registry.contentOccurrenceOf.bind(registry),
    rootOfOccurrence: registry.rootOfOccurrence.bind(registry),
    isReferenceNode: registry.isReferenceNode.bind(registry),
    resolveRef: registry.resolveRef.bind(registry),
    resolveRefInOccurrence: registry.resolveRefInOccurrence.bind(registry),
    // plan-2572: the maintenance target list resolves stored step references
    // (scope + referrer) through the one ComponentReference resolver.
    resolve: registry.resolve.bind(registry),
    // Stored references and node-local components use the seeded real registry,
    // including occurrence scoping and typed misses on the addressed node.
    storedNode: registry.storedNode.bind(registry),
    readStoredRef: registry.readStoredRef.bind(registry),
    componentOn: registry.componentOn.bind(registry),
    // plan-2741: the signal badge falls back to a scene search for an untyped
    // signal key; the seeded real registry answers it (no hit = empty list).
    search: registry.search.bind(registry),
    // The bake needs names to resolve against; `_bakeCurrent` returns null
    // without a registry at all, so the empty list is the "resolve nothing"
    // answer rather than a missing one.
    getGltfNodeNames: (): string[] => [...gltfNodeNames],
    getGltfNodeIndex: (path: string): number => gltfNodeNames.indexOf(path),
    // plan-2305/2306: a RobotIK/Drive/Kinematic edit drops cached robot kinematics.
    // The double caches none, so the invalidation is a no-op.
    invalidateRobotKinematics: (): void => {},

    // ── Not modelled: present so the gap is loud, never silently undefined ──
    getByPath: (_path: string): never => notModelled('getByPath'),
    getAll: (): never => notModelled('getAll'),
    findInParent: (): never => notModelled('findInParent'),
    findInChildren: (): never => notModelled('findInChildren'),
    findAllInChildren: (): never => notModelled('findAllInChildren'),
    findNodeForUser: (): never => notModelled('findNodeForUser'),
    forEachNode: (): never => notModelled('forEachNode'),
    size: (): never => notModelled('size'),
    scopeFor: (): never => notModelled('scopeFor'),
    enclosingScope: (): never => notModelled('enclosingScope'),
    registerNode: (): never => notModelled('registerNode'),
    registerOccurrence: (): never => notModelled('registerOccurrence'),
    registerSubtreeIds: (): never => notModelled('registerSubtreeIds'),
    registerNodeIdInParentDocument: (): never => notModelled('registerNodeIdInParentDocument'),
    unregisterSubtree: (): never => notModelled('unregisterSubtree'),
    unregisterComponent: (): never => notModelled('unregisterComponent'),
    recomputePathsForSubtrees: (): never => notModelled('recomputePathsForSubtrees'),
    getComponentTypes: (): never => notModelled('getComponentTypes'),
    getComponentsAt: (): never => notModelled('getComponentsAt'),
    getComponentsForSignal: (): never => notModelled('getComponentsForSignal'),
    resolveAddressIn: (): never => notModelled('resolveAddressIn'),
    getReferencesTo: (): never => notModelled('getReferencesTo'),
    identityProblemsOf: (): never => notModelled('identityProblemsOf'),
    dropPendingRefs: (): never => notModelled('dropPendingRefs'),
    captureGltfProvenance: (): never => notModelled('captureGltfProvenance'),
    restoreGltfProvenance: (): never => notModelled('restoreGltfProvenance'),
    replaceGltfNodeSource: (): never => notModelled('replaceGltfNodeSource'),
  };
}
