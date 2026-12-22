// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Pure stored-reference rewriting. JSON locations keep their original coordinates;
 * copy-on-write touches only changed ancestors, including simultaneous dictionary swaps. */
import { isConnectionAddress } from './rv-connection-address';
import { relativeAddress } from './rv-reference-writer';
import { componentParamEffectiveKey } from '../planning/rv-planning-component-params';
import type { JsonLocation, StoredReferenceDocument, StoredReferenceInventory, StoredReferenceMap,
  StoredReferenceRewrite, StoredReferenceSite, StoredReferenceChange } from './rv-stored-reference-sites';

export const STALE_STORED_REFERENCE_INVENTORY = 'The stored-reference inventory no longer matches the document. Collect its references again.';
const own = (value: unknown, key: PropertyKey): boolean => !!value && typeof value === 'object' && Object.hasOwn(value, key);
const pathKey = (path: JsonLocation): string => JSON.stringify(path);
function at(document: unknown, path: JsonLocation): unknown {
  let value = document;
  for (const key of path) { if (!own(value, key)) throw new Error(STALE_STORED_REFERENCE_INVENTORY); value = (value as Record<string, unknown>)[key]; }
  return value;
}
interface Edit { value?: string; children: Map<string | number, Edit>; renamed?: string }
function edited(value: unknown, edit: Edit): unknown {
  if (edit.value !== undefined) return edit.value;
  if (!edit.children.size) return value;
  if (!value || typeof value !== 'object') throw new Error(STALE_STORED_REFERENCE_INVENTORY);
  if (Array.isArray(value)) {
    const copy = value.slice();
    for (const [key, child] of edit.children) copy[Number(key)] = edited(value[Number(key)], child);
    return copy;
  }
  const record = value as Record<string, unknown>;
  if ([...edit.children.values()].some(child => child.renamed !== undefined)) {
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => {
      const child = edit.children.get(key); return [child?.renamed ?? key, child ? edited(entry, child) : entry];
    }));
  }
  const copy = { ...record };
  for (const [key, child] of edit.children) Object.defineProperty(copy, key, {
    value: edited(record[key], child), writable: true, enumerable: true, configurable: true,
  });
  return copy;
}

/** Full addresses in and out. An out-of-scope target is reported but never written
 * into a relative slot. A duplicate target/key refuses the ENTIRE rewrite, while
 * ordinary orphan and opaque sites stay verbatim. The caller owns relocation. */
export function rewriteStoredReferences<T extends StoredReferenceDocument>(
  inventory: StoredReferenceInventory<T>, map: StoredReferenceMap,
): StoredReferenceRewrite<T> {
  const result: StoredReferenceRewrite<T> = { document: inventory.document,
    rewritten: [], unchanged: [], orphaned: [], notRewritable: [] };
  // Validate before mapping, including key-shaped sites: a removed parent or a
  // changed value is a stale inventory, never a TypeError or an overwrite.
  for (const context of inventory.contexts ?? []) {
    let value: unknown = inventory.document;
    for (const key of context.location) value = own(value, key) ? (value as Record<string, unknown>)[key] : undefined;
    if ((JSON.stringify(value) ?? 'undefined') !== context.expected) throw new Error(STALE_STORED_REFERENCE_INVENTORY);
  }
  for (const site of inventory.sites) if ((JSON.stringify(at(inventory.document, site.location)) ?? 'undefined') !== site.expected) {
    throw new Error(STALE_STORED_REFERENCE_INVENTORY);
  }
  const pending: StoredReferenceChange[] = [];
  for (const site of inventory.sites) {
    if (!site.rewritable || site.fullAddress === null) {
      (site.reason === 'selection-missing' || site.reason === 'selection-ambiguous' ? result.orphaned : result.notRewritable).push(site); continue;
    }
    const next = typeof map === 'function' ? map(site.fullAddress, site)
      : 'get' in map && typeof map.get === 'function' ? map.get(site.fullAddress)
        : own(map, site.fullAddress) ? (map as Readonly<Record<string, string | null>>)[site.fullAddress] : undefined;
    if (next === null) { result.orphaned.push(site); continue; }
    if (next === undefined || next === site.fullAddress) { result.unchanged.push(site); continue; }
    if (!isConnectionAddress(next)) throw new Error(`The address map returned an invalid address for ${site.id}.`);
    const stored = relativeAddress(site.scope!, next);
    if (stored === null) { result.notRewritable.push({ ...site, reason: 'moved-out-of-scope' }); continue; }
    const key = site.edit.kind === 'planning-key' ? componentParamEffectiveKey(stored, site.edit.component!, site.edit.field!) ?? undefined
      : site.edit.kind === 'key' ? stored : undefined;
    if ((site.edit.kind === 'planning-key' || site.edit.kind === 'key') && !key) { result.orphaned.push(site); continue; }
    pending.push({ site, address: stored, ...(key ? { key } : {}) });
  }
  if (!pending.length) return result;
  const pendingBySite = new Map(pending.map(change => [change.site.id, change]));
  const keyChanges = pending.filter(change => change.key !== undefined);
  const rejected = new Map<StoredReferenceSite, string>();
  const groups = new Map<string, typeof keyChanges>();
  for (const change of keyChanges) {
    const parent = pathKey(change.site.location.slice(0, -1)); const group = groups.get(parent) ?? [];
    group.push(change); groups.set(parent, group);
  }
  for (const changes of groups.values()) {
    const parent = at(inventory.document, changes[0].site.location.slice(0, -1));
    const origins = new Set(changes.map(change => change.site.location.at(-1)));
    const destinations = new Map<string, typeof keyChanges>();
    for (const change of changes) { const list = destinations.get(change.key!) ?? []; list.push(change); destinations.set(change.key!, list); }
    const queue: typeof keyChanges = [];
    const reject = (change: typeof keyChanges[number]): void => {
      if (!rejected.has(change.site)) { rejected.set(change.site, 'rewrite-key-collision'); queue.push(change); }
    };
    for (const change of changes) if (destinations.get(change.key!)!.length > 1 || (own(parent, change.key!) && !origins.has(change.key))) reject(change);
    // A rejected rename stops freeing its original key; only dependents need
    // reconsideration. Work stays linear even for long rename dependency chains.
    for (let i = 0; i < queue.length; i++) for (const dependent of destinations.get(String(queue[i].site.location.at(-1))) ?? []) reject(dependent);
  }
  const targets = new Map<string, StoredReferenceSite[]>();
  for (const site of inventory.sites) if ((site.rewritable || site.reason === 'selection-ambiguous') && (site.kind === 'variant' || site.kind === 'planning-selection')) {
    // Both parsers identify a selected property by address/component/field; many
    // different properties of the same node are legal. Variants have separate lists.
    const key = JSON.stringify([site.kind, site.location.slice(0, -3), pendingBySite.get(site.id)?.address ?? site.address, site.owner.component, site.owner.field]);
    const group = targets.get(key) ?? []; group.push(site); targets.set(key, group);
  }
  for (const sites of targets.values()) if (sites.length > 1 && sites.some(site => pendingBySite.has(site.id))) {
    for (const site of sites) rejected.set(site, 'rewrite-target-collision');
  }
  if (rejected.size) {
    const reported = new Set<StoredReferenceSite>();
    for (const change of pending) {
      const reason = rejected.get(change.site);
      if (reason) { result.orphaned.push({ ...change.site, reason }); reported.add(change.site); }
      else result.notRewritable.push({ ...change.site, reason: 'rewrite-blocked-by-collision' });
    }
    for (const [site, reason] of rejected) if (!reported.has(site)) result.orphaned.push({ ...site, reason });
    return result;
  }
  // Without any key change, there is no dictionary enumeration/rebuild. Ordinary
  // values and renames both use the same sparse tree of original JSON locations.
  const edits: Edit = { children: new Map() };
  for (const change of pending) {
    let edit = edits;
    for (const key of change.site.location) { let child = edit.children.get(key); if (!child) { child = { children: new Map() }; edit.children.set(key, child); } edit = child; }
    if (change.key === undefined) edit.value = change.address; else edit.renamed = change.key;
  }
  result.document = edited(inventory.document, edits) as T;
  result.rewritten = pending;
  return result;
}
