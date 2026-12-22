// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Marker-wide, pure JSON pass. The inventory is the ONLY list of stored sites.
 * Archives are opaque; placement override keys have already been folded. */
import { buildForwardMap, deriveLevelIds, type IntegrateContext } from './rv-reference-integrate-map';
import { IntegrationPlanError } from './rv-reference-integrate-plan';
import { inventoryStoredReferences, rewriteStoredReferences, type StoredReferenceDocument } from './rv-stored-reference-sites';

export interface IntegrationAddressContext extends IntegrateContext { placementName: string }
export interface IntegrationAddressProblem { code: string; detail: string }
const baseType = (key: string): string => key.replace(/_\d+$/, '');

/** Only an exact, unique owned path wholly outside the integrated subtrees is
 * proof of non-impact. This never turns a path/name into a stored identity. */
function unaffectedLegacyPaths(document: StoredReferenceDocument, integrated: ReadonlySet<string>): Set<string> {
  type Node = { name?: string; children?: number[]; extras?: { realvirtual?: { NodeId?: string; AssetReference?: { embedded?: boolean } } } };
  const nodes = (document.nodes ?? []) as Node[];
  const scene = document.scenes?.[document.scene ?? 0] as { nodes?: number[]; name?: string } | undefined;
  const candidates = new Map<string, boolean[]>();
  const visited = new Set<number>();
  const walk = (index: number, path: string, inside: boolean): void => {
    if (visited.has(index)) return; visited.add(index);
    const node = nodes[index]; if (!node) return;
    const rv = node.extras?.realvirtual;
    inside ||= !!rv?.NodeId && integrated.has(rv.NodeId);
    const here = path ? `${path}/${node.name ?? ''}` : node.name ?? '';
    const add = (value: string): void => { const matches = candidates.get(value) ?? []; matches.push(!inside); candidates.set(value, matches); };
    add(here); if (scene?.name) add(`${scene.name}/${here}`);
    if (rv?.AssetReference && rv.AssetReference.embedded !== true) return;
    for (const child of node.children ?? []) walk(child, here, inside);
  };
  for (const index of scene?.nodes ?? []) walk(index, '', false);
  return new Set([...candidates].filter(([, matches]) => matches.length === 1 && matches[0]).map(([path]) => path));
}

export function rewriteIntegrationAddresses<T extends StoredReferenceDocument>(document: T, contexts: readonly IntegrationAddressContext[],
  inventoryOf = inventoryStoredReferences,
  remintedIds: readonly string[] = [],
): {
  document: T; problems: IntegrationAddressProblem[]; changedNodeIds: ReadonlySet<string>;
} {
  const maps = new Map<string, ReturnType<typeof buildForwardMap>>();
  const scopes = new Map<string, string>();
  const removedReferenceRoots = new Set<string>();
  const mapOwners = new Map<string, string>();
  const fail = (code: string, message: string): never => { throw new IntegrationPlanError(code, message); };
  const mergeTargets = (context: IntegrateContext, owner: string): void => {
    removedReferenceRoots.add(`#${context.placementId}`);
    const ids = deriveLevelIds(context.placementId, context.content);
    for (const id of [context.placementId, ...ids.values()]) {
      if (mapOwners.has(id) && mapOwners.get(id) !== owner) fail('integration-address-map-collision',
        `The address maps for ${owner} and ${mapOwners.get(id)} share NodeId ${id}. Integrate these placements separately after repairing their identities.`);
      mapOwners.set(id, owner);
    }
    if (context.recursive) for (const [sourceId, level] of Object.entries(context.content.inner ?? {})) if (level) {
      mergeTargets({ placementId: ids.get(sourceId)!, recursive: true, content: level }, owner);
    }
  };
  for (const context of contexts) {
    if (maps.has(context.placementId)) fail('integration-address-map-collision',
      `Placement ${context.placementId} occurs twice in this marker. Select each placement once.`);
    maps.set(context.placementId, buildForwardMap(context)); scopes.set(context.placementId, context.placementId);
    mergeTargets(context, context.placementId);
  }
  for (const id of remintedIds) if (mapOwners.has(id)) fail('integration-address-map-collision',
    `NodeId ${id} from an integration map occurs twice after insertion. Repair the conflicting identity before integrating.`);
  // A deterministic derived id must never alias existing owned content or another map.
  const ids = new Set<string>();
  for (const node of document.nodes ?? []) {
    const id = (node as { extras?: { realvirtual?: { NodeId?: string } } })?.extras?.realvirtual?.NodeId;
    if (!id) continue;
    if (mapOwners.has(id) && ids.has(id)) fail('integration-address-map-collision', `NodeId ${id} occurs twice after insertion. Repair the duplicate identity before integrating.`);
    ids.add(id);
  }
  const inventory = inventoryOf(document);
  const safeLegacyPaths = unaffectedLegacyPaths(document, new Set(maps.keys()));
  const problems: IntegrationAddressProblem[] = [];
  const macros = new Map<string, string>();
  const into = (address: string | null): boolean => address !== null && maps.has(address.split('#')[0].split('/')[0]);
  const unresolved = new Set<string>();
  const mapped = (address: string): string | undefined => {
    const map = maps.get(address.split('#')[0].split('/')[0]);
    if (!map) return undefined;
    const result = map.map(address);
    if (result.unresolved) { unresolved.add(address); return address; }
    return result.address;
  };
  const signalTargets = new Map<string, boolean>();
  for (const site of inventory.sites) {
    if ((site.kind === 'variant' || site.kind === 'planning-selection')
      && ['AssetReference', 'PlacementMeta', 'AssetOverrides'].includes(baseType(site.owner.component ?? ''))) {
      const losesTarget = site.fullAddress !== null && removedReferenceRoots.has(mapped(site.fullAddress) ?? site.fullAddress);
      if (losesTarget) {
        const label = site.kind === 'variant' ? `Variant "${site.owner.key}"` : 'Planning scenario selection';
        let planning: unknown = document;
        if (site.kind === 'planning-selection') for (const key of site.location.slice(0, -3)) planning = (planning as Record<string, unknown>)[key];
        const scenarios = site.kind === 'planning-selection' ? Object.keys((planning as { scenarios?: Record<string, unknown> }).scenarios ?? {}) : [];
        fail(site.kind === 'variant' ? 'integration-variant-target-removed' : 'integration-planning-target-removed',
          `${label}${scenarios.length ? ` (scenario ${[...new Set(scenarios)].join(', ')})` : ''} targets ${site.owner.component}.${site.owner.field} on integrated placement ${site.address}. That component is removed. Remove this entry before integrating.`);
      }
    }
    if (site.kind === 'macro') {
      if (into(site.fullAddress)) {
        let macro: unknown = document;
        for (const key of site.location.slice(0, site.location.indexOf('Macros') + 2)) macro = (macro as Record<string, unknown>)[key];
        macros.set(JSON.stringify(site.location.slice(0, site.location.indexOf('Macros') + 2)), String((macro as { name?: string }).name ?? '(unnamed)'));
      }
      continue;
    }
    if (site.kind === 'planning-value' && site.reason === 'selection-missing') {
      problems.push({ code: 'integration-planning-value-orphaned', detail: `Scenario "${site.location.at(-2)}" has a value whose target address is unavailable because its selection is missing. It was retained; restore the selection or remove the unused value.` });
      continue;
    }
    // Plain NAME_FIELDS are semantic names and remain verbatim. Legacy paths have
    // no identity proof; reject a possibly affected path, never resolve by a suffix.
    if (site.reason === 'legacy-path' && site.kind !== 'name-field') {
      if (!safeLegacyPaths.has(site.written)) {
        fail('integration-legacy-path', `Stored path "${site.written}" (${site.owner.component}.${site.owner.field}) may target the integrated placement. Replace it with a supported address or remove it before integrating.`);
      }
    }
    if (site.reason === 'selection-ambiguous' && into(site.fullAddress)) fail('integration-planning-selection-ambiguous',
      `Scenario selection for "${site.address}" is ambiguous. Remove duplicate selections before integrating.`);
    if (site.kind === 'override-key' && site.owner.nodeId && scopes.has(site.owner.nodeId)) fail('integration-address-moved-out-of-scope',
      `Override key at ${site.id} survived folding and has no unambiguous document owner. Consolidate the placement overrides before integrating.`);
    if (!site.rewritable && (into(site.fullAddress) || (site.scope === null && into(site.address))
      || (site.owner.nodeId && scopes.has(site.owner.nodeId) && site.kind === 'signal-mapping'))) {
      fail(site.reason === 'legacy-path' ? 'integration-legacy-path' : 'integration-address-not-rewritable',
        `Stored ${site.kind} at ${site.id} cannot be rewritten (${site.reason}). Repair or remove this entry before integrating.`);
    }
    // The tree step has already moved placement mappings to their exact own-slot
    // carriers. A remaining placement-scoped container has no supported relocation.
    if (site.scope && scopes.has(site.scope)) {
      fail('integration-address-moved-out-of-scope', `Stored ${site.kind} at ${site.id} was not relocated to its slot owner. Move or remove this entry before integrating.`);
    }
    if (site.kind === 'signal-mapping' && site.location.at(-1) === 'componentAddress' && site.fullAddress) {
      let entry: unknown = document;
      for (const key of site.location.slice(0, -1)) entry = (entry as Record<string, unknown>)[key];
      const mapping = entry as Record<string, unknown>;
      const next = mapped(site.fullAddress);
      const key = JSON.stringify([site.location.slice(0, -2), next ?? site.fullAddress, mapping.slot, mapping.componentType]);
      const changed = next !== undefined && next !== site.fullAddress;
      if (signalTargets.has(key) && (changed || signalTargets.get(key))) fail('integration-address-collision',
        `Signal mappings at ${site.id} would bind the same slot twice. Remove the conflicting mapping before integrating.`);
      signalTargets.set(key, changed);
    }
  }
  const rewritten = rewriteStoredReferences(inventory, address => mapped(address));
  for (const site of rewritten.orphaned) {
    if (site.reason?.startsWith('rewrite-')) fail('integration-address-collision',
      `Rewriting ${site.kind} at ${site.id} would create a duplicate (${site.reason}). Remove the conflicting entry before integrating.`);
    if (site.reason === 'selection-ambiguous' && into(site.fullAddress)) fail('integration-planning-selection-ambiguous',
      `Scenario selection for "${site.address}" is ambiguous. Remove duplicate selections before integrating.`);
  }
  for (const site of rewritten.notRewritable) if (site.reason === 'moved-out-of-scope') {
    fail('integration-address-moved-out-of-scope', `Stored ${site.kind} at ${site.id} would leave its owner scope. Move or remove this entry before integrating.`);
  }
  // One warning per physical site, including the exact owner and field. The fold
  // deliberately does not emit a second, value-only warning for the same override.
  for (const site of inventory.sites) if (site.kind !== 'macro' && site.fullAddress && unresolved.has(site.fullAddress)) {
    problems.push({ code: 'integration-address-unmapped',
      detail: `Owner ${site.owner.nodeId ?? site.owner.block ?? 'document'}, ${site.owner.component ?? site.kind}.${site.owner.field ?? site.owner.key ?? ''}: address "${site.fullAddress}" names no content of the part. It was retained verbatim; repair the reference when its target is available.` });
  }
  if (macros.size) problems.push({ code: 'integration-macros-unchanged',
    detail: `${macros.size} saved macro(s) (${[...macros.values()].slice(0, 4).join(', ')}${macros.size >= 5 ? ', ...' : ''}) contain addresses into the integrated placements. Their arguments were retained verbatim; update those macros before replaying them.` });
  // The core cannot know whether external DES experiments exist. Phase 3's
  // integration dialog owns that reminder; no unconditional warning here.
  const changedNodeIds = new Set(rewritten.rewritten.flatMap(change => change.site.owner.nodeId ? [change.site.owner.nodeId] : []));
  return { document: rewritten.document, problems, changedNodeIds };
}
