// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only inventory of broken addresses stored by the open document. */
import { normalizeRefTypes } from './rv-ref-types';
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { childOccurrence, fullNodeAddress, parseNodeAddress, ROOT_OCCURRENCE } from './rv-node-id';
import { identityIdOf } from './rv-decode-identity';
import {
  getAssetOverrides, getAssetReference, makeSubtreeResolvers, resolveAssetOverrides,
  type ComponentPatch,
} from './rv-asset-reference';
import { getFieldDescriptor, getRawOdtDef, type OdtSchemaNode } from './rv-component-registry';
import { visitReferences, type VisitedReference } from './rv-node-path-rewrite.mjs';

export interface RetargetSite {
  /** Physical location in the storing document, independent of diagnostic reporters. */
  id: string;
  kind: 'field' | 'override' | 'socket' | 'mapping';
  owner: string;
  storeOccurrence: string;
  component: string;
  trail: (string | number)[];
  value: unknown;
  expectedTypes: string[];
  label: string;
}
export interface RetargetCandidate { nodeId: string; displayPath: string }
export interface RetargetGroup {
  address: string;
  occurrence: string;
  oldId: string;
  placement: string;
  sites: RetargetSite[];
  expectedTypes: string[];
}

const componentType = (key: string): string => key.replace(/_\d+$/, '');
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const extrasOf = (node: Object3D): Record<string, unknown> => node.userData?.realvirtual ?? {};

function occurrenceResolvers(registry: NodeRegistry, occurrence: string) {
  const root = registry.rootOfOccurrence(occurrence)!;
  // A placement root belongs to its parent file. Only its forward-only content
  // id may name it inside the placed file; the placement's own id must not leak in.
  return makeSubtreeResolvers(root, node => node === root && registry.docOccurrenceOf(root) !== occurrence
    ? registry.contentRootIdOf(root) : identityIdOf(node));
}

/** Schema metadata, including reference leaves in arrays/inline structs. */
function expectedType(component: string, ref: VisitedReference): string[] {
  const type = componentType(component);
  let prop: OdtSchemaNode | undefined = getRawOdtDef(type)?.properties?.[ref.field];
  let expected = prop?.refType ?? getFieldDescriptor(type, ref.field)?.refType;
  for (const key of ref.trail) {
    const definition = prop?.$ref?.replace('#/$defs/', '');
    const properties = definition ? getRawOdtDef(definition)?.properties : prop?.properties;
    if (typeof key === 'number') prop = prop?.items;
    else prop = properties?.[key];
    expected = prop?.refType ?? expected;
  }
  return normalizeRefTypes(expected);
}

/** Candidates stay in the occurrence and satisfy each site's union of allowed types. */
export function retargetCandidates(registry: NodeRegistry, group: RetargetGroup): RetargetCandidate[] {
  const out: RetargetCandidate[] = [];
  const root = registry.rootOfOccurrence(group.occurrence);
  if (!root) return out;
  const lookup = occurrenceResolvers(registry, group.occurrence);
  for (const address of registry.getRegisteredAddresses()) {
    const { occurrence, nodeId } = parseNodeAddress(address);
    if (occurrence !== group.occurrence) continue;
    const node = registry.getNodeByAddress(nodeId, occurrence);
    if (!node) continue;
    if (lookup.isAmbiguous?.(`#${nodeId}`)) continue;
    const types = new Set(Object.keys(extrasOf(node)).map(componentType));
    // Override keys require ALL patched component types; a reference value
    // accepts ANY declared refType. Different sites must all be satisfied.
    const accepts = group.sites.length
      ? group.sites.every(site => site.kind === 'override'
        ? site.expectedTypes.every(type => types.has(type))
        : !site.expectedTypes.length || site.expectedTypes.some(type => types.has(type)))
      : group.expectedTypes.every(type => types.has(type));
    if (!accepts) continue;
    out.push({ nodeId, displayPath: registry.getPathForNode(node) ?? node.name });
  }
  return out.sort((a, b) => a.displayPath.localeCompare(b.displayPath) || a.nodeId.localeCompare(b.nodeId));
}

/** No writes, diagnostics-store reads, cap, or dependency on viewer/plugin implementations. */
export function inventoryRetargetReferences(registry: NodeRegistry): RetargetGroup[] {
  const groups = new Map<string, RetargetGroup>();
  const seen = new Set<string>();
  const root = registry.rootOfOccurrence(ROOT_OCCURRENCE);
  if (!root) return [];

  // Reuse the override resolver's strict ambiguity verdict. This also sees duplicate
  // ids that the registry deliberately keeps out of its reverse index.
  const resolvers = new Map<string, ReturnType<typeof makeSubtreeResolvers>>();
  function resolver(occurrence: string) {
    let lookup = resolvers.get(occurrence);
    if (!lookup) {
      lookup = occurrenceResolvers(registry, occurrence);
      resolvers.set(occurrence, lookup);
    }
    return lookup;
  }
  function add(address: string, site: RetargetSite): void {
    const { occurrence, nodeId } = parseNodeAddress(address);
    if (!occurrence || !nodeId || !registry.hasOccurrence(occurrence)) return;
    if (resolver(occurrence).isAmbiguous?.(`#${nodeId}`)) return;
    if (seen.has(site.id)) return;
    seen.add(site.id);
    let group = groups.get(address);
    if (!group) {
      const placement = registry.rootOfOccurrence(occurrence)!;
      group = { address: fullNodeAddress(occurrence, nodeId), occurrence, oldId: nodeId,
        placement: registry.getPathForNode(placement) ?? placement.name, sites: [], expectedTypes: [] };
      groups.set(address, group);
    }
    group.sites.push(site);
    group.expectedTypes = [...new Set([...group.expectedTypes, ...site.expectedTypes])].sort();
  }
  function missing(address: string, scope: string, site: RetargetSite): void {
    const result = registry.resolveRefInOccurrence(scope, { address });
    if (result.status === 'unresolved' && result.reason === 'missing' && result.address) add(result.address, site);
  }
  function site(owner: Object3D, kind: RetargetSite['kind'], component: string,
    trail: (string | number)[], value: unknown, expectedTypes: string[], label: string): RetargetSite {
    const address = registry.getAddressForNode(owner) ?? registry.getPathForNode(owner) ?? owner.uuid;
    return { id: JSON.stringify([address, component, trail]), kind, owner: address,
      storeOccurrence: ROOT_OCCURRENCE, component, trail, value, expectedTypes, label };
  }
  function fields(owner: Object3D, extras: Record<string, unknown>, prefix: (string | number)[] = []): void {
    visitReferences(extras, ref => {
      if (ref.kind !== 'ref' || ref.form !== 'address' || !ref.address) return;
      const trail = [...prefix, ref.field, ...ref.trail];
      missing(ref.address, ROOT_OCCURRENCE, site(owner, 'field', ref.componentKey, trail,
        ref.value, expectedType(ref.componentKey, ref), `${ref.componentKey}.${ref.field}`));
    }, { skipComponent: key => key === 'AssetOverrides' });
  }
  function mappings(owner: Object3D, extras: Record<string, unknown>, prefix: (string | number)[] = [], bindScope?: string): void {
    for (const [component, data] of Object.entries(extras)) {
      if (!record(data)) continue;
      const field = component === 'PlacementMeta' ? 'signalMappings' : componentType(component) === 'SignalLinks' ? 'Mappings' : null;
      if (!field || !Array.isArray(data[field])) continue;
      const scope = bindScope ?? (registry.isReferenceNode(owner) ? registry.contentOccurrenceOf(owner) : registry.docOccurrenceOf(owner));
      data[field].forEach((mapping: unknown, index: number) => {
        if (!record(mapping)) return;
        for (const key of ['componentAddress', 'sourceAddress']) {
          const value = mapping[key];
          if (typeof value !== 'string' || (key === 'sourceAddress' && mapping.sourceKind !== 'internal')) continue;
          const targetScope = key === 'sourceAddress' ? ROOT_OCCURRENCE : scope;
          if (targetScope === null) continue;
          missing(value, targetScope, site(owner, 'mapping', component, [...prefix, field, index, key], value, [], 'mapping'));
        }
      });
    }
  }
  function overrides(owner: Object3D): void {
    const stored = getAssetOverrides(owner);
    const occurrence = registry.contentOccurrenceOf(owner);
    if (!stored || !occurrence) return;
    const raw = extrasOf(owner).AssetOverrides;
    const original = record(raw) && record(raw.byAddress) ? raw.byAddress : {};
    // Route nested addresses through the SAME resolver, one registered occurrence
    // at a time. An absent occurrence (pending/failed/disabled) is never an orphan.
    function inspect(scope: string, entries: Record<string, ComponentPatch>, keys: Record<string, string>): void {
      if (!registry.hasOccurrence(scope)) return;
      const resolved = resolveAssetOverrides({ byAddress: entries }, resolver(scope), { occurrence: scope, assetId: getAssetReference(owner)?.assetId ?? '' });
      for (const orphan of resolved.orphaned) {
        if (orphan.reason !== undefined || orphan.addressing !== 'address') continue;
        const key = keys[orphan.key];
        const patch = entries[orphan.key];
        const { nodeId } = parseNodeAddress(orphan.key);
        const socket = Object.hasOwn(patch, 'AssetReference');
        add(fullNodeAddress(scope, nodeId), site(owner, socket ? 'socket' : 'override', 'AssetOverrides',
          ['byAddress', key], original[key] ?? patch, socket ? [] : Object.keys(patch).map(componentType),
          socket ? 'socket' : `override ${Object.keys(patch).join(', ')}`));
      }
      for (const nested of resolved.nested) {
        const child = nested.segments.reduce((chain, id) => childOccurrence(chain, id), scope);
        if (nested.address) inspect(child, { [nested.address]: nested.patch }, { [nested.address]: keys[nested.key] });
      }
    }
    inspect(occurrence, stored.byAddress, Object.fromEntries(Object.keys(stored.byAddress).map(key => [key, key])));
    for (const [key, patch] of Object.entries(original)) {
      if (!record(patch)) continue;
      const prefix = ['AssetOverrides', 'byAddress', key];
      fields(owner, patch, prefix);
      const relative = parseNodeAddress(key).occurrence;
      const target = registry.resolveRefInOccurrence(occurrence, { address: key });
      const bindScope = target.status === 'resolved' && registry.isReferenceNode(target.node)
        ? registry.contentOccurrenceOf(target.node)
        : relative ? `${occurrence}/${relative}` : occurrence;
      if (bindScope !== null) mappings(owner, patch, prefix, bindScope);
    }
  }

  const walk = (node: Object3D): void => {
    if (registry.docOccurrenceOf(node) !== ROOT_OCCURRENCE) return;
    const extras = extrasOf(node);
    fields(node, extras);
    mappings(node, extras);
    if (registry.isReferenceNode(node)) overrides(node);
    if (!registry.isReferenceNode(node)) for (const child of node.children) walk(child);
  };
  walk(root);
  return [...groups.values()].sort((a, b) => a.address.localeCompare(b.address));
}
