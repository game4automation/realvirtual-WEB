// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { inventoryStoredReferences, rewriteStoredReferences, type StoredReferenceDocument } from '../src/core/engine/rv-stored-reference-sites';
import { STALE_STORED_REFERENCE_INVENTORY } from '../src/core/engine/rv-stored-reference-rewrite';

const ref = (address: string) => ({ type: 'ComponentReference', address });
const extras = (document: StoredReferenceDocument) => (document.nodes![0] as { extras: { realvirtual: Record<string, any> } }).extras.realvirtual;
function doc(value: Record<string, unknown>, metadata: Record<string, unknown> = {}, identified = true) {
  return { scenes: [{ nodes: [0, 1], extras: { realvirtual: { idVersion: 1, ...metadata } } }], nodes: [
    { extras: { realvirtual: { ...(identified ? { NodeId: 'p' } : {}), ...value } } }, { extras: { realvirtual: { NodeId: 'target' } } },
  ] };
}
const placed = () => doc({ AssetReference: { assetId: 'part' }, AssetOverrides: { byAddress: { '#leaf': { X: { v: 1 } } } },
  PlacementMeta: { signalMappings: [{ componentAddress: '#leaf' }] } });

describe('stored-reference Fix1 contracts', () => {
  it('inventories both legacy group prefixes as active, non-rewritable node paths', () => {
    const document = doc({ Group: { GroupNamePrefix: 'Root/Prefix' }, Kinematic: { GroupNamePrefix: 'Root/Prefix' } });
    const inventory = inventoryStoredReferences(document);
    expect(inventory.sites).toHaveLength(2);
    for (const site of inventory.sites) expect(site).toMatchObject({ kind: 'legacy-prefix', written: 'Root/Prefix', rewritable: false, reason: 'legacy-path' });
    const result = rewriteStoredReferences(inventory, {}); expect(result.document).toBe(document); expect(result.notRewritable).toHaveLength(2);
  });
  it('an identity map over full addresses writes nothing into relative keys or placement mappings', () => {
    const document = placed(); const result = rewriteStoredReferences(inventoryStoredReferences(document), { 'p#leaf': 'p#leaf' });
    expect(result.document).toBe(document); expect(result.rewritten).toEqual([]); expect(result.unchanged).toHaveLength(2);
  });
  it('relativizes targets within the same scope and reports targets that leave it without writing them', () => {
    const document = placed(); const inventory = inventoryStoredReferences(document);
    const within = rewriteStoredReferences(inventory, { 'p#leaf': 'p/b#new' });
    expect(extras(within.document).AssetOverrides.byAddress).toEqual({ 'b#new': { X: { v: 1 } } });
    expect(extras(within.document).PlacementMeta.signalMappings[0].componentAddress).toBe('b#new');
    const outside = rewriteStoredReferences(inventory, { 'p#leaf': '#new' });
    expect(outside.document).toBe(document); expect(outside.rewritten).toEqual([]);
    expect(outside.notRewritable.map(site => site.reason)).toEqual(['moved-out-of-scope', 'moved-out-of-scope']);
  });
  for (const kind of ['variant', 'planning-selection'] as const) it(`refuses the whole rewrite when ${kind} target triples converge`, () => {
    const rows = ['#a', '#b'].map(address => ({ address, component: 'Drive', field: 'Speed', value: 1 }));
    const metadata = kind === 'variant' ? { Variants: { version: 1, active: null, variants: [{ id: 'v', name: 'V', revision: 0, overrides: rows }] } }
      : { PlanningScenarios: { version: 1, selection: rows, scenarios: {} } };
    const document = doc({ X: { Target: ref('#target') } }, metadata);
    const result = rewriteStoredReferences(inventoryStoredReferences(document), { '#a': '#same', '#b': '#same', '#target': '#other' });
    expect(result.document).toBe(document); expect(result.rewritten).toEqual([]);
    expect(result.orphaned.filter(site => site.reason === 'rewrite-target-collision')).toHaveLength(2);
  });
  it('keeps separate variants and different selected fields independent', () => {
    const document = doc({}, { Variants: { version: 1, active: null, variants: ['a', 'b'].map(id => ({ id, name: id, revision: 0, overrides: [{ address: `#${id}`, component: 'Drive', field: 'Speed', value: 1 }] })) },
      PlanningScenarios: { version: 1, selection: [{ address: '#a', component: 'Drive', field: 'Speed' }, { address: '#b', component: 'Drive', field: 'Acceleration' }], scenarios: {} } });
    const result = rewriteStoredReferences(inventoryStoredReferences(document), { '#a': '#same', '#b': '#same' });
    expect(result.orphaned).toEqual([]); expect(result.rewritten).toHaveLength(4);
  });
  it('does not borrow the outer placement scope for AssetOverrides inside its override patch', () => {
    const document = doc({ AssetReference: { assetId: 'part' }, AssetOverrides: { byAddress: { '#socket': {
      AssetReference: { assetId: 'tool' }, AssetOverrides: { byAddress: { '#inner': { X: { v: 1 } } } },
    } } } });
    const nested = inventoryStoredReferences(document).sites.find(site => site.owner.key === '#inner')!;
    expect(nested).toMatchObject({ scope: null, fullAddress: null, rewritable: false, reason: 'override-scope-unknown' });
  });
  it('distinguishes a missing placement identity, a placement root and an invalid selection', () => {
    const missing = inventoryStoredReferences(doc({ AssetReference: { assetId: 'part' }, PlacementMeta: { signalMappings: [{ componentAddress: '#leaf' }] },
      AssetOverrides: { byAddress: { '#leaf': { X: {} } } } }, {}, false));
    expect(missing.sites.map(site => site.reason)).toEqual(['owner-id-missing', 'owner-id-missing']);
    const root = inventoryStoredReferences(doc({ PlacementMeta: { signalMappings: [{ componentAddress: '.' }] } }));
    expect(root.sites[0].reason).toBe('placement-root');
    const selection = inventoryStoredReferences(doc({}, { PlanningScenarios: { version: 1, selection: [{ address: '#target', component: 7, field: {} }], scenarios: {} } }));
    expect(selection.sites[0]).toMatchObject({ reason: 'selection-invalid', rewritable: false });
  });
  it('copies only changed ancestors and retains untouched branches, even with a large unrelated JSON block', () => {
    const untouched = { mesh: Array.from({ length: 1000 }, (_, i) => i) };
    const document = doc({ X: { Target: ref('#target'), untouched }, Other: { untouched } });
    const before = JSON.stringify(document); const result = rewriteStoredReferences(inventoryStoredReferences(document), { '#target': '#new' });
    expect(JSON.stringify(document)).toBe(before); expect(result.document).not.toBe(document);
    expect(result.document.scenes).toBe(document.scenes); expect(result.document.nodes![1]).toBe(document.nodes[1]);
    expect(extras(result.document).X.untouched).toBe(untouched); expect(extras(result.document).Other).toBe(extras(document).Other);
  });
  for (const removed of [false, true]) it(`reports a stale inventory clearly when a reference parent is ${removed ? 'removed' : 'changed'}`, () => {
    const document = placed(); const inventory = inventoryStoredReferences(document);
    if (removed) delete extras(document).AssetOverrides; else extras(document).AssetOverrides.byAddress['#leaf'].X.v = 2;
    expect(() => rewriteStoredReferences(inventory, { 'p#leaf': 'p#new' })).toThrow(STALE_STORED_REFERENCE_INVENTORY);
  });
  it('also rejects stale owner identities and selection metadata without copying unrelated data', () => {
    const document = placed(); const inventory = inventoryStoredReferences(document);
    extras(document).NodeId = 'different-owner';
    expect(() => rewriteStoredReferences(inventory, { 'p#leaf': 'p#new' })).toThrow(STALE_STORED_REFERENCE_INVENTORY);
    const selected = doc({}, { PlanningScenarios: { version: 1, selection: [{ address: '#target', component: 'Drive', field: 'Speed' }], scenarios: {} } });
    const old = inventoryStoredReferences(selected);
    (selected.scenes[0].extras.realvirtual as Record<string, any>).PlanningScenarios.selection[0].field = 'Acceleration';
    expect(() => rewriteStoredReferences(old, { '#target': '#new' })).toThrow(STALE_STORED_REFERENCE_INVENTORY);
  });
  it('detects existing local macro addresses and occurrence addresses, without interpreting colors or unknown local tokens', () => {
    const document = doc({}, { Macros: [{ steps: [{ args: { color: '#ff0000', local: '#target', missing: '#unknown', nested: 'p#leaf' } }] }] });
    expect(inventoryStoredReferences(document).sites.map(site => site.address).sort()).toEqual(['#target', 'p#leaf']);
  });
  it('keeps a Connections path containing # as legacy unless the file declares idVersion 1', () => {
    const value = { Connections: { connections: [{ source: 'Line/Conveyor#2', target: 'Line/Target' }] } };
    const legacy = doc(value, { idVersion: undefined });
    const sites = inventoryStoredReferences(legacy).sites;
    expect(sites).toHaveLength(2); for (const site of sites) expect(site).toMatchObject({ address: null, reason: 'legacy-path', rewritable: false });
    const versioned = inventoryStoredReferences(doc(value)).sites; expect(versioned[0]).toMatchObject({ address: 'Line/Conveyor#2', rewritable: true });
  });
  it('finds untyped address records only in schema-declared reference slots and preserves the untyped representation', () => {
    const value = { address: '#target', componentType: 'PLCInputBool' };
    const document = doc({ WebIOModule: { Channels: [{ Source: value }] }, UnknownData: { Source: value } });
    const sites = inventoryStoredReferences(document); expect(sites.sites).toHaveLength(1);
    expect(sites.sites[0]).toMatchObject({ kind: 'component', address: '#target', owner: { component: 'WebIOModule', field: 'Channels.0.Source' } });
    const result = rewriteStoredReferences(sites, { '#target': '#new' });
    expect(extras(result.document).WebIOModule.Channels[0].Source).toEqual({ address: '#new', componentType: 'PLCInputBool' });
    expect(extras(document).WebIOModule.Channels[0].Source).toEqual(value);
    expect(extras(result.document).UnknownData).toBe(extras(document).UnknownData);
  });
});
