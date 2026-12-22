// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lazy, read-only admission using the same authored-reference inventory as save/audit. */
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { getCapabilities } from '../engine/rv-component-registry';
import { forEachStoredReference, type StoredReference } from '../engine/rv-reference-audit';
import { fullNodeAddress, parseNodeAddress } from '../engine/rv-node-id';
import { resolvedReferenceHolders, resolvedReferences } from '../engine/rv-resolved-reference-holders';
import { storedReadOptions, hasCarriedRootComponent } from '../engine/rv-carried-root-keys';

export const PLACEMENT_EXTERNAL_REFERENCES = 'placement-has-external-references';
const below = (value: string, root: string): boolean => value === root || value.startsWith(root + '/');

/** Private runtimes can retain deployed references after authored fields change. */
export interface PlacementReferenceHolder { holder: Object3D; component: string; field: string }
type PlacementReferenceVeto = (registry: NodeRegistry, roots: readonly Object3D[]) => readonly PlacementReferenceHolder[];
const referenceVetoes = new Set<PlacementReferenceVeto>();
export function registerPlacementReferenceVeto(veto: PlacementReferenceVeto): () => void {
  referenceVetoes.add(veto);
  return () => { referenceVetoes.delete(veto); };
}

export class PlacementExternalReferencesError extends Error {
  readonly kind = PLACEMENT_EXTERNAL_REFERENCES;
  constructor(placement: string, holders: readonly string[], components = holders.length, retainedOnly = false) {
    super(`Cannot switch '${placement}' on or off: ${components} component(s) outside it still refer to it (${holders.slice(0, 5).join('; ')}). Switching a placement that other parts of the model refer to is not supported yet.${retainedOnly ? ' The reference to it was changed, but the running model still uses it: save your changes and reload the document first.' : ''}`);
  }
}

/** Shared by admission and the actual forward/rollback structural body, including undo/redo. */
export function assertPlacementReferences(registry: NodeRegistry, addresses: readonly string[]): void {
  if (!addresses.length) return;
  const roots = addresses.map(address => {
    const { occurrence, nodeId } = parseNodeAddress(address);
    return { address, occurrence: occurrence ? `${occurrence}/${nodeId}` : nodeId,
      node: registry.getNodeByAddress(nodeId, occurrence) };
  });
  const within = (address: string, node: Object3D): boolean => {
    // Identity addresses stay authoritative even after runtime re-parenting.
    if (address.includes('#')) {
      const { occurrence } = parseNodeAddress(address);
      return roots.some(root => address === root.address || below(occurrence, root.occurrence));
    }
    // Failed occurrence registration can leave built content with only a path.
    // Its holders still belong to the subtree recreated by the switch.
    for (let n: Object3D | null = node; n; n = n.parent) {
      if (roots.some(root => n === root.node)) return true;
    }
    return false;
  };
  const unsupported = new Set<string>();
  const components = new Set<string>();
  const authoredTargets = new Set<string>();
  const inspect = (referrer: Object3D, holder: string, extras: Record<string, unknown>): void => {
    if (within(holder, referrer)) return; // this holder is recreated with the switched content
    forEachStoredReference(extras, ref => {
      const fields = getCapabilities(ref.componentType.replace(/_\d+$/, '')).placementRebindFields;
      if (fields.includes(ref.field)) return;
      const value = ref.stored ?? ref.writtenPath;
      // List references follow their outer override provenance before carried-root content scope.
      const listDrive = ref.componentType.replace(/_\d+$/, '') === 'MotionGroup' && ref.field === 'Axes'
        && ref.subPath?.replace(/\.path$/, '') === 'Drive';
      const options = listDrive ? storedReadOptions(referrer, ref.componentType, ref.field, value)
        ?? (hasCarriedRootComponent(referrer, ref.componentType) ? { scope: referrer } : undefined) : undefined;
      const read = registry.readStoredRef(options?.scope ? null : referrer, value,
        { kind: ref.source === 'nameField' ? 'name' : 'path', ...options });
      const address = 'address' in read ? read.address : undefined;
      const targetsRootComponent = !!ref.targetComponentType;
      let targets = roots.some(root => address === root.address ? targetsRootComponent
        : address ? below(parseNodeAddress(address).occurrence, root.occurrence) : false);
      if (!targets && read.status === 'resolved') {
        targets = roots.some(root => {
          for (let n: Object3D | null = read.node; n; n = n.parent) {
            if (n === root.node) return n !== read.node || targetsRootComponent;
          }
          return false;
        });
      }
      // An OFF occurrence has no live target to resolve. Use exact scope-relative
      // path prefixes as well; never bind or guess a target to perform admission.
      if (!targets && (!ref.form || ref.form === 'path' || ref.form === 'unresolved')) {
        targets = pathTargetsPlacement(registry, referrer, ref, roots, targetsRootComponent);
      }
      if (targets || roots.some(root => address === root.address || (read.status === 'resolved' && read.node === root.node))) {
        authoredTargets.add(`${holder} ${ref.componentType}.${ref.field}`);
      }
      if (targets) {
        // Authored and retained inventories describe the same top-level field.
        // Audit subpaths (including the internal .path leaf) are not extra holders.
        unsupported.add(`${holder} ${ref.componentType}.${ref.field}`);
        components.add(`${holder} ${ref.componentType}`);
      }
    }, undefined, true);
    // Overrides store references in the writing document's scope (node-identity 9).
    // Inventory the virtual holder as well, even when its content is currently OFF.
    const overrides = extras.AssetOverrides as { byAddress?: Record<string, Record<string, unknown>> } | undefined;
    const patches = Object.entries(overrides?.byAddress ?? {});
    if (!patches.length) return;
    const { occurrence: holderOccurrence, nodeId: holderId } = parseNodeAddress(holder);
    const content = holderOccurrence ? `${holderOccurrence}/${holderId}` : holderId;
    for (const [relative, patch] of patches) {
      const { occurrence, nodeId } = parseNodeAddress(relative);
      inspect(referrer, fullNodeAddress(occurrence ? `${content}/${occurrence}` : content, nodeId), patch);
    }
  };
  registry.forEachNode((path, node) => {
    if (registry.getPathForNode(node) !== path) return;
    const address = registry.getAddressForNode(node);
    const extras = node.userData.realvirtual as Record<string, unknown> | undefined;
    if (extras) inspect(node, address ?? path, extras);
  });
  let retainedOnly = false;
  for (const weak of resolvedReferenceHolders) {
    const holder = weak.deref();
    const refs = holder && resolvedReferences.get(holder);
    if (!refs) { resolvedReferenceHolders.delete(weak); continue; }
    if (refs.registry !== registry) continue;
    const path = registry.getPathForNode(refs.node);
    if (!path || registry.getNode(path) !== refs.node) continue;
    const address = registry.getAddressForNode(refs.node) ?? path;
    if (within(address, refs.node)) continue;
    const component = refs.component ?? registry.getComponentsAt(path).find(([, instance]) => instance === holder)?.[0]
      ?? holder!.constructor.name;
    const rebound = getCapabilities(component.replace(/_\d+$/, '')).placementRebindFields;
    for (const [field, targets] of refs.fields) {
      if (rebound.includes(field)) continue;
      const affected = [...targets].some(([value, retainsContent]) => {
        const ref = value as { isObject3D?: boolean; node?: Object3D };
        const target = typeof value === 'string' ? registry.getNode(value) : ref.isObject3D ? value as Object3D : ref.node;
        return roots.some(root => {
          for (let n: Object3D | null | undefined = target; n; n = n.parent) {
            if (n === root.node) return n !== target || retainsContent || !ref.isObject3D;
          }
          return false;
        });
      });
      if (!affected) continue;
      const location = `${address} ${component}.${field}`;
      unsupported.add(location);
      components.add(`${address} ${component}`);
      if (!authoredTargets.has(location)) retainedOnly = true;
    }
  }
  const liveRoots = roots.flatMap(root => root.node ? [root.node] : []);
  for (const veto of referenceVetoes) for (const ref of veto(registry, liveRoots)) {
    const address = registry.getAddressForNode(ref.holder) ?? registry.getPathForNode(ref.holder);
    if (!address || within(address, ref.holder)) continue;
    unsupported.add(`${address} ${ref.component}.${ref.field}`);
    components.add(`${address} ${ref.component}`);
    if (!authoredTargets.has(`${address} ${ref.component}.${ref.field}`)) retainedOnly = true;
  }
  if (unsupported.size) throw new PlacementExternalReferencesError(
    roots.map(root => root.node?.name || root.address).join(', '), [...unsupported], components.size, retainedOnly);
}

function pathTargetsPlacement(registry: NodeRegistry, holder: Object3D, ref: StoredReference,
  roots: readonly { node: Object3D | null }[], rootComponent: boolean): boolean {
  const scope = registry.enclosingScope(holder);
  const written = ref.writtenPath.trim().replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  const readings = [written];
  const slash = written.indexOf('/');
  if (slash > 0 && scope.rootNames.has(written.slice(0, slash))) readings.push(written.slice(slash + 1));
  return roots.some(root => {
    const path = root.node && registry.getPathForNode(root.node);
    if (!path) return false;
    return readings.some(p => {
      const candidate = scope.rootPath ? `${scope.rootPath}/${p}` : p;
      return candidate === path ? rootComponent : candidate.startsWith(path + '/');
    });
  });
}
