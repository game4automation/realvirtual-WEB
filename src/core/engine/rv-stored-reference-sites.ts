// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * All ACTIVE stored references of one glTF document, including valid/local references.
 * This is deliberately independent of the broken-reference retarget inventory. The
 * input and every descriptor are JSON; neither collecting nor rewriting edits the input.
 * Load this module on demand. Archive text (Binding/Baseline/IntegratedSources) is opaque.
 *
 * Writers/readers: visitReferences / PATH_FIELDS / NAME_FIELDS; AssetOverrides.byAddress;
 * rv-variant-model (all overrides); rv-planning-scenario + componentParamEffectiveKey;
 * rv-macro-store (args, including JSON text, detection only); rv-signal-mapping-address.
 * Connections' string endpoints are also addresses (rv-connection-address), although
 * visitReferences classifies their legacy string shape as a path. DES experiment keys,
 * KPI prop:<address>|<component>|<field> keys and snapshots live OUTSIDE the GLB in
 * experiment/run stores: no private-store access or rewrite here (plan-2492 non-goal).
 */
import { visitReferences } from './rv-node-path-rewrite.mjs';
import { componentParamEffectiveKey } from '../planning/rv-planning-component-params';
import { isConnectionAddress } from './rv-connection-address';
import { visitStoredSchemaReferences } from './rv-stored-reference-schema';
import { childOccurrence, fullNodeAddress, parseNodeAddress } from './rv-node-id';

export type JsonLocation = Array<string | number>;
type RecordValue = Record<string, unknown>;
export interface StoredReferenceDocument extends RecordValue { nodes?: unknown[]; scenes?: unknown[]; scene?: number }
export interface StoredReferenceSite {
  id: string;
  kind: 'component' | 'path-field' | 'name-field' | 'legacy-prefix' | 'override-key' | 'variant' | 'planning-selection' | 'planning-value' | 'macro' | 'signal-mapping';
  /** Exact physical position, including a dictionary KEY for key-shaped sites. */
  location: JsonLocation;
  owner: { node?: number; nodeId?: string; component?: string; field?: string; block?: string; key?: string };
  address: string | null;
  written: string;
  /** Snapshot of this exact JSON location; detects edits after collecting the inventory. */
  expected: string;
  /** Scope of the written address; null means a damaged owner prevents exact qualification. */
  scope: string | null;
  fullAddress: string | null;
  rewritable: boolean;
  reason?: string;
  edit: { kind: 'value' | 'key' | 'planning-key' | 'none'; component?: string; field?: string };
}
export interface StoredReferenceInventory<T extends StoredReferenceDocument = StoredReferenceDocument> {
  document: T;
  sites: StoredReferenceSite[];
  /** Scope/selection metadata is snapshotted once, never the whole document. */
  contexts?: Array<{ location: JsonLocation; expected: string }>;
}
export interface StoredReferenceChange { site: StoredReferenceSite; address: string; key?: string }
export interface StoredReferenceRewrite<T> {
  document: T;
  rewritten: StoredReferenceChange[];
  unchanged: StoredReferenceSite[];
  orphaned: StoredReferenceSite[];
  notRewritable: StoredReferenceSite[];
}
/** Keys are full document addresses. A callback can use the descriptor's storing scope.
 * Results are FULL document addresses too. They are relativized to the storing scope;
 * moving outside it is a finding, never an implicit relocation. null = orphan; absent = unchanged. */
export type StoredReferenceMap = ReadonlyMap<string, string | null> | Readonly<Record<string, string | null>>
  | ((address: string, site: StoredReferenceSite) => string | null | undefined);

const record = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value);
const baseType = (key: string): string => key.replace(/_\d+$/, '');
/** These names/ids use their own graph/generator namespace, not NodeId addressing.
 * Integration preserves names and graph ids. Converting them would invent a second rule. */
export const NON_NODE_REFERENCE_FIELDS = [
  { component: 'Path', field: 'id', reason: 'Path-network identity, not a NodeId; kept verbatim.' },
  { component: 'Path', field: 'successors', reason: 'Edges name Path.id values in the path network; kept verbatim.' },
  { component: 'PathBlock', field: 'host', reason: 'Host block name in its path network; node names are preserved, never replaced with NodeIds.' },
  { component: 'PathBlock', field: 'hostPathId', reason: 'Host path-network id, not a NodeId; kept verbatim.' },
  { component: 'PathBlock', field: 'frontPathId', reason: 'Front-fragment path-network id, not a NodeId; kept verbatim.' },
  { component: 'Chain', field: 'NameChainElement', reason: 'Name prefix for generated elements, not a node reference; kept verbatim.' },
] as const;
const fullAddress = (scope: string | null, address: string | null): string | null => {
  if (scope === null || address === null || !isConnectionAddress(address)) return null;
  const { occurrence, nodeId } = parseNodeAddress(address);
  return fullNodeAddress(occurrence ? childOccurrence(scope, occurrence) : scope, nodeId);
};

/** The default scene and its own nodes only; materialized/legacy foreign children are not this file. */
export function inventoryStoredReferences<T extends StoredReferenceDocument>(document: T, options: {
  /** A caller relocating stored mappings may retain their OLD bind scope until rewriting. */
  signalMappingScopes?: ReadonlyMap<string, string>;
} = {}): StoredReferenceInventory<T> {
  const sites: StoredReferenceSite[] = [];
  const seen = new Set<string>();
  const scene = document.scenes?.[document.scene ?? 0];
  const sceneExtras = record(scene) && record(scene.extras) && record(scene.extras.realvirtual) ? scene.extras.realvirtual : {};
  const versioned = sceneExtras.idVersion === 1;
  const localIds = new Set<string>();
  const contexts = new Map<string, { location: JsonLocation; expected: string }>();
  const read = (location: JsonLocation): unknown => {
    let value: unknown = document;
    for (const key of location) value = value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as RecordValue)[key] : undefined;
    return value;
  };
  const remember = (location: JsonLocation): void => {
    const key = JSON.stringify(location);
    if (!contexts.has(key)) contexts.set(key, { location, expected: JSON.stringify(read(location)) ?? 'undefined' });
  };
  if (record(scene)) remember(['scenes', document.scene ?? 0, 'extras', 'realvirtual', 'idVersion']);
  const add = (site: Omit<StoredReferenceSite, 'id' | 'fullAddress' | 'expected'>): void => {
    const id = JSON.stringify([site.location, site.edit.kind, site.address]);
    if (seen.has(id)) return;
    if (site.owner.node !== undefined) {
      remember(['nodes', site.owner.node, 'extras', 'realvirtual', 'NodeId']);
      remember(['nodes', site.owner.node, 'extras', 'realvirtual', 'AssetReference']);
    }
    seen.add(id); sites.push({ ...site, id, fullAddress: fullAddress(site.scope, site.address), expected: JSON.stringify(read(site.location)) ?? 'undefined' });
  };
  const components = (extras: RecordValue, prefix: JsonLocation, owner: StoredReferenceSite['owner'], scope = '', overridePatch = false): void => {
    visitReferences(extras, ref => {
      if (ref.form === 'path' && !ref.path) return; // an unbound slot stores no target
      const connection = versioned && baseType(ref.componentKey) === 'Connections' && ref.kind === 'path'
        && typeof ref.value === 'string' && isConnectionAddress(ref.value);
      const address = ref.form === 'address' ? ref.address! : connection ? ref.value as string : null;
      const location = [...prefix, ref.componentKey, ref.field, ...ref.trail];
      if (ref.form === 'address') location.push('address');
      if (ref.form === 'unresolved') location.push('unresolvedPath');
      else if (ref.form === 'path' && record(ref.value)) location.push('path');
      const usable = address !== null && isConnectionAddress(address);
      add({ kind: ref.kind === 'ref' ? 'component' : ref.kind === 'name' ? 'name-field' : 'path-field', location,
        owner: { ...owner, component: ref.componentKey, field: [ref.field, ...ref.trail].join('.') },
        address, scope, written: address ?? ref.unresolvedPath ?? ref.path, rewritable: usable,
        ...(usable ? {} : { reason: ref.form === 'unresolved' ? 'unresolved-path' : address ? 'invalid-address' : 'legacy-path' }),
        edit: { kind: usable ? 'value' : 'none' } });
    }, { skipComponent: key => ['AssetOverrides', 'IntegratedReference', 'IntegratedSources', 'Variants', 'PlanningScenarios', 'Macros'].includes(baseType(key)) });
    for (const [component, value] of Object.entries(extras)) {
      if (!record(value)) continue;
      const type = baseType(component);
      if (['AssetOverrides', 'IntegratedReference', 'IntegratedSources', 'Variants', 'PlanningScenarios', 'Macros'].includes(type)) {
        // These containers have their own scope/opaque-text rules below.
      } else visitStoredSchemaReferences(component, value, (reference, trail) => {
        const data = record(reference) ? reference : undefined;
        const address = typeof data?.address === 'string' ? data.address : null;
        const path = typeof data?.unresolvedPath === 'string' ? data.unresolvedPath : typeof data?.path === 'string' ? data.path : typeof reference === 'string' ? reference : '';
        if (!address && !path) return;
        const usable = address !== null && isConnectionAddress(address);
        add({ kind: 'component', location: [...prefix, component, ...trail, ...(data ? [address ? 'address' : typeof data.unresolvedPath === 'string' ? 'unresolvedPath' : 'path'] : [])],
          owner: { ...owner, component, field: trail.join('.') }, address, scope, written: address ?? path, rewritable: usable,
          ...(usable ? {} : { reason: data?.unresolvedPath !== undefined ? 'unresolved-path' : 'legacy-path' }), edit: { kind: usable ? 'value' : 'none' } });
      });
      if (type === 'Group' || type === 'Kinematic') {
        const prefixValue = value.GroupNamePrefix;
        const pathField = record(prefixValue) && typeof prefixValue.unresolvedPath === 'string' ? 'unresolvedPath' : 'path';
        const path = typeof prefixValue === 'string' ? prefixValue : record(prefixValue) && typeof prefixValue[pathField] === 'string' ? prefixValue[pathField] as string : '';
        if (path) add({ kind: 'legacy-prefix', location: [...prefix, component, 'GroupNamePrefix', ...(record(prefixValue) ? [pathField] : [])],
          owner: { ...owner, component, field: 'GroupNamePrefix' }, address: null, scope, written: path,
          rewritable: false, reason: 'legacy-path', edit: { kind: 'none' } });
      }
      const field = type === 'PlacementMeta' ? 'signalMappings' : type === 'SignalLinks' ? 'Mappings' : null;
      if (field && Array.isArray(value[field])) value[field].forEach((mapping, index) => {
        if (!record(mapping)) return;
        const ref = extras.AssetReference;
        // A patch into a foreign file does not tell whether its target is itself a
        // reference. Without that file's identity, the bind scope is unknowable.
        const componentScope = overridePatch ? null : options.signalMappingScopes?.get(owner.nodeId ?? '')
          ?? (record(ref) && ref.embedded !== true ? owner.nodeId ?? null : scope);
        for (const key of ['componentAddress', 'sourceAddress', 'componentPath']) {
          if (key === 'sourceAddress' && mapping.sourceKind !== 'internal') continue;
          if (key === 'componentPath' && typeof mapping.componentAddress === 'string') continue;
          const written = mapping[key]; if (typeof written !== 'string' || !written) continue;
          const address = key === 'componentPath' ? null : written;
          const targetScope = key === 'sourceAddress' ? '' : componentScope;
          const usable = address !== null && isConnectionAddress(address) && targetScope !== null;
          const reason = written === '.' && key !== 'sourceAddress' ? 'placement-root'
            : targetScope === null ? overridePatch ? 'mapping-scope-unknown' : 'owner-id-missing'
              : address === null ? 'legacy-path' : 'invalid-address';
          add({ kind: 'signal-mapping', location: [...prefix, component, field, index, key],
            owner: { ...owner, component, field: `${field}.${index}.${key}` }, scope: targetScope, address, written,
            rewritable: usable, ...(usable ? {} : { reason }), edit: { kind: usable ? 'value' : 'none' } });
        }
      });
      if (type !== 'AssetOverrides') continue;
      const ref = extras.AssetReference;
      const targetScope = overridePatch ? null : record(ref) && ref.embedded !== true ? owner.nodeId ?? null : null;
      for (const by of ['byAddress', 'byNodeId', 'byPath', 'legacyByPath']) {
        const patches = value[by]; if (!record(patches)) continue;
        for (const [key, patch] of Object.entries(patches)) {
          const address = by === 'byAddress' ? key : by === 'byNodeId' ? `#${key}` : null;
          const usable = by === 'byAddress' && targetScope !== null && isConnectionAddress(key);
          add({ kind: 'override-key', location: [...prefix, component, by, key], owner: { ...owner, component, block: by, key },
            scope: targetScope, address, written: key, rewritable: usable,
            ...(usable ? {} : { reason: by !== 'byAddress' ? 'legacy-override-key' : !overridePatch && record(ref) && !owner.nodeId ? 'owner-id-missing' : 'override-scope-unknown' }), edit: { kind: usable ? 'key' : 'none' } });
          // VALUES are read from the storing document, never the override target's file.
          if (record(patch)) components(patch, [...prefix, component, by, key], owner, scope, true);
        }
      }
    }
  };
  const block = (extras: RecordValue, prefix: JsonLocation): void => {
    components(extras, prefix, {});
    const variants = extras.Variants;
    if (record(variants) && Array.isArray(variants.variants)) variants.variants.forEach((variant, vi) => {
      if (!record(variant) || !Array.isArray(variant.overrides)) return;
      variant.overrides.forEach((override, oi) => {
        if (!record(override) || typeof override.address !== 'string') return;
        remember([...prefix, 'Variants', 'version']);
        remember([...prefix, 'Variants', 'variants', vi, 'overrides', oi]);
        const usable = variants.version === 1 && isConnectionAddress(override.address)
          && typeof override.component === 'string' && typeof override.field === 'string';
        add({ kind: 'variant', location: [...prefix, 'Variants', 'variants', vi, 'overrides', oi, 'address'],
          owner: { block: 'Variants', key: String(variant.id), component: String(override.component), field: String(override.field) },
          address: override.address, scope: '', written: override.address, rewritable: usable,
          ...(usable ? {} : { reason: 'unsupported-variant' }), edit: { kind: usable ? 'value' : 'none' } });
      });
    });
    const planning = extras.PlanningScenarios;
    if (record(planning)) {
      remember([...prefix, 'PlanningScenarios', 'version']);
      remember([...prefix, 'PlanningScenarios', 'selection']);
      const selection = Array.isArray(planning.selection) ? planning.selection : [];
      const targets = new Map<string, Array<{ address: string; component: string; field: string }>>();
      selection.forEach((target, index) => {
        if (!record(target) || typeof target.address !== 'string') return;
        const valid = typeof target.component === 'string' && typeof target.field === 'string'
          && componentParamEffectiveKey(target.address, target.component, target.field) !== null;
        const usable = planning.version === 1 && isConnectionAddress(target.address) && valid;
        add({ kind: 'planning-selection', location: [...prefix, 'PlanningScenarios', 'selection', index, 'address'],
          owner: { block: 'PlanningScenarios', component: String(target.component), field: String(target.field) },
          address: target.address, scope: '', written: target.address, rewritable: usable,
          ...(usable ? {} : { reason: !valid ? 'selection-invalid' : 'unsupported-selection' }), edit: { kind: usable ? 'value' : 'none' } });
        if (typeof target.component !== 'string' || typeof target.field !== 'string') return;
        const key = componentParamEffectiveKey(target.address, target.component, target.field);
        if (key) { const list = targets.get(key) ?? []; list.push({ address: target.address, component: target.component, field: target.field }); targets.set(key, list); }
      });
      for (const site of sites) if (site.kind === 'planning-selection' && site.address && site.rewritable) {
        const key = componentParamEffectiveKey(site.address, site.owner.component!, site.owner.field!);
        if (!key || (targets.get(key)?.length ?? 0) !== 1) {
          site.rewritable = false; site.reason = 'selection-ambiguous'; site.edit = { kind: 'none' };
        }
      }
      if (record(planning.scenarios)) for (const [scenario, values] of Object.entries(planning.scenarios)) {
        if (!record(values)) continue;
        for (const key of Object.keys(values)) {
          if (!key.startsWith('component.a')) continue;
          const matches = targets.get(key) ?? [];
          const target = matches[0];
          const usable = planning.version === 1 && matches.length === 1 && isConnectionAddress(target.address);
          add({ kind: 'planning-value', location: [...prefix, 'PlanningScenarios', 'scenarios', scenario, key],
            owner: { block: 'PlanningScenarios', key, ...(target ? { component: target.component, field: target.field } : {}) },
            address: target?.address ?? null, scope: '', written: key, rewritable: usable,
            ...(usable ? {} : { reason: matches.length === 0 ? 'selection-missing' : 'selection-ambiguous' }),
            edit: usable ? { kind: 'planning-key', component: target.component, field: target.field } : { kind: 'none' } });
        }
      }
    }
    const macroWalk = (value: unknown, location: JsonLocation): void => {
      if (typeof value === 'string') {
        // Lexical detection only. Arguments can contain JSON text or command-specific
        // languages; no schema gives us authority to rewrite any of those strings.
        for (const match of value.matchAll(/(?:[^\s"'\\{},\[\]()#]+\/)*[^\s"'\\{},\[\]()#]*#[^\s"'\\{},\[\]()#]+/g)) {
          const address = match[0];
          if (isConnectionAddress(address) && (!address.startsWith('#') || localIds.has(address.slice(1)))) add({ kind: 'macro', location, owner: { block: 'Macros' },
            address, scope: '', written: value, rewritable: false, reason: 'macro-arguments-opaque', edit: { kind: 'none' } });
        }
      } else if (Array.isArray(value)) value.forEach((entry, i) => macroWalk(entry, [...location, i]));
      else if (record(value)) for (const [key, entry] of Object.entries(value)) macroWalk(entry, [...location, key]);
    };
    if (Array.isArray(extras.Macros)) extras.Macros.forEach((macro, mi) => {
      if (!record(macro) || !Array.isArray(macro.steps)) return;
      macro.steps.forEach((step, si) => { if (record(step)) macroWalk(step.args, [...prefix, 'Macros', mi, 'steps', si, 'args']); });
    });
  };
  const sceneIndex = document.scene ?? 0;
  const nodes = document.nodes ?? [];
  const visited = new Set<number>();
  const walk = (index: number): void => {
    if (visited.has(index)) return; visited.add(index);
    const node = nodes[index]; if (!record(node)) return;
    const extras = record(node.extras) && record(node.extras.realvirtual) ? node.extras.realvirtual : {};
    const owner = { node: index, ...(typeof extras.NodeId === 'string' && extras.NodeId ? { nodeId: extras.NodeId } : {}) };
    if (owner.nodeId) localIds.add(owner.nodeId);
    components(extras, ['nodes', index, 'extras', 'realvirtual'], owner);
    const reference = extras.AssetReference;
    if (record(reference) && reference.embedded !== true) return;
    if (Array.isArray(node.children)) for (const child of node.children) if (typeof child === 'number') walk(child);
  };
  if (record(scene) && Array.isArray(scene.nodes)) for (const index of scene.nodes) { if (typeof index === 'number') walk(index); }
  else nodes.forEach((_, index) => walk(index));
  if (record(scene) && record(scene.extras) && record(scene.extras.realvirtual)) block(scene.extras.realvirtual, ['scenes', sceneIndex, 'extras', 'realvirtual']);
  return { document, sites, contexts: [...contexts.values()] };
}

export { rewriteStoredReferences } from './rv-stored-reference-rewrite';
