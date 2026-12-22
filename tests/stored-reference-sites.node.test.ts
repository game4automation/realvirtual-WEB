// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, type Object3D } from 'three';
import { inventoryStoredReferences, rewriteStoredReferences, type StoredReferenceDocument } from '../src/core/engine/rv-stored-reference-sites';
import { componentParamEffectiveKey } from '../src/core/planning/rv-planning-component-params';
import { setNodeId, parseNodeAddress } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { integrateReferenceNode } from '../src/core/engine/rv-reference-integrate';
import { buildForwardMap, buildInverseMap } from '../src/core/engine/rv-reference-integrate-map';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';

const ref = (address: string) => ({ type: 'ComponentReference', address });
const key = (address: string) => componentParamEffectiveKey(address, 'Drive', 'TargetSpeed')!;
const patch = { X: { Target: ref('#local') } };
function fixture() {
  return { scene: 0, scenes: [{ nodes: [0], extras: { realvirtual: { idVersion: 1,
    Variants: { version: 1, active: 'first', variants: [
      { id: 'first', name: 'First', overrides: [{ address: 'p#leaf', component: 'Drive', field: 'TargetSpeed', value: 1 }] },
      { id: 'inactive', name: 'Inactive', overrides: [{ address: '#local', component: 'Drive', field: 'TargetSpeed', value: 2 }] },
    ] },
    PlanningScenarios: { version: 1, active: 'Base', selection: [
      { address: 'p#leaf', component: 'Drive', field: 'TargetSpeed' }, { address: '#local', component: 'Drive', field: 'TargetSpeed' },
    ], scenarios: { Base: { [key('p#leaf')]: 3, [key('p#gone')]: 8, 'yard.rate': 10 }, Other: { [key('#local')]: 4 } } },
    Macros: [{ name: 'Move', steps: [{ kind: 'command', args: { address: '#local', valueJson: JSON.stringify({ Target: ref('p#leaf') }) } }] }],
    IntegratedSources: { opaque: 'j["p#not-active"]' }, Other: { address: '#not-a-reference', text: 'p#not-a-reference' },
  } } }], nodes: [
    { children: [1, 2], extras: { realvirtual: { NodeId: 'owner',
      X: { Local: ref('#local'), Nested: [ref('p#leaf')], Gone: ref('p#gone'), assetId: '#not-a-reference' },
      Kinematic: { Parent: { address: '#local' } }, Source: { ThisObjectAsMU: { address: '#local' } },
      Connections: { connections: [{ id: 'edge', source: 'p#leaf', target: '#local', config: { note: '#not-a-reference' } }] },
      SignalLinks: { Mappings: [{ componentAddress: '#local', sourceKind: 'internal', sourceAddress: 'p#leaf', signal: '#external-name' },
        { componentAddress: '#local', sourceKind: 'connect', sourceAddress: '#protocol-address', signal: 'PLC.Out' }] },
      IntegratedReference: { Binding: JSON.stringify({ reference: { assetId: 'part' }, overrides: { Target: ref('p#not-active') } }), Baseline: 'abcd1234' },
    } } },
    { children: [3], extras: { realvirtual: { NodeId: 'p', AssetReference: { assetId: 'part' },
      AssetOverrides: { byAddress: { '#leaf': structuredClone(patch) } },
      PlacementMeta: { signalMappings: [{ componentAddress: '#leaf', sourceKind: 'internal', sourceAddress: '#local' }] },
    } } },
    { extras: { realvirtual: { NodeId: 'local' } } },
    { extras: { realvirtual: { NodeId: 'foreign', X: { Target: ref('#foreign-must-not-be-visited') } } } },
    { extras: { realvirtual: { NodeId: 'unreachable', X: { Target: ref('#unreachable') } } } },
  ] };
}

describe('complete active stored-reference sites', () => {
  it('finds all and only the declared sites, including local/valid references, inactive variants and both signal scopes', () => {
    const document = fixture(); const before = JSON.stringify(document);
    const inventory = inventoryStoredReferences(document); const sites = inventory.sites;
    expect(JSON.stringify(document)).toBe(before);
    expect(sites.map(site => [site.kind, site.fullAddress]).sort()).toEqual([
      ['component', '#local'], ['component', 'p#leaf'], ['component', 'p#gone'], ['component', '#local'],
      ['path-field', '#local'], ['name-field', '#local'], ['path-field', 'p#leaf'], ['path-field', '#local'],
      ['override-key', 'p#leaf'], ['variant', 'p#leaf'], ['variant', '#local'],
      ['planning-selection', 'p#leaf'], ['planning-selection', '#local'],
      ['planning-value', 'p#leaf'], ['planning-value', null], ['planning-value', '#local'],
      ['macro', '#local'], ['macro', 'p#leaf'],
      ['signal-mapping', '#local'], ['signal-mapping', 'p#leaf'], ['signal-mapping', '#local'],
      ['signal-mapping', 'p#leaf'], ['signal-mapping', '#local'],
    ].sort());
    expect(new Set(sites.map(site => JSON.stringify(site.location))).size).toBe(sites.length);
    expect(sites.find(site => site.kind === 'override-key')).toMatchObject({ address: '#leaf', scope: 'p', fullAddress: 'p#leaf' });
    expect(sites.filter(site => site.kind === 'signal-mapping' && site.owner.nodeId === 'p').map(site => [site.address, site.scope])).toEqual([
      ['#leaf', 'p'], ['#local', ''],
    ]);
    expect(JSON.parse(JSON.stringify(inventory))).toEqual(inventory); // no closures, objects or runtime handles
  });

  it('rewrites every supported site exactly, rehashes every scenario through selection, retains macros/orphans and all unrelated bytes', () => {
    const document = fixture(); const before = JSON.stringify(document);
    const inventory = JSON.parse(JSON.stringify(inventoryStoredReferences(document)));
    const result = rewriteStoredReferences(inventory, new Map([['p#leaf', '#new-leaf'], ['#local', '#new-local'], ['p#gone', null]]));
    const expected = fixture(); const scene = expected.scenes[0].extras.realvirtual;
    scene.Variants.variants[0].overrides[0].address = '#new-leaf'; scene.Variants.variants[1].overrides[0].address = '#new-local';
    scene.PlanningScenarios.selection[0].address = '#new-leaf'; scene.PlanningScenarios.selection[1].address = '#new-local';
    const base = scene.PlanningScenarios.scenarios.Base;
    const old = base[key('p#leaf')]; delete base[key('p#leaf')]; base[key('#new-leaf')] = old;
    const other = scene.PlanningScenarios.scenarios.Other; delete other[key('#local')]; other[key('#new-local')] = 4;
    const own = expected.nodes[0].extras.realvirtual;
    own.X!.Local = ref('#new-local'); own.X!.Nested![0] = ref('#new-leaf');
    own.Kinematic!.Parent.address = '#new-local'; own.Source!.ThisObjectAsMU.address = '#new-local';
    own.Connections!.connections[0].source = '#new-leaf'; own.Connections!.connections[0].target = '#new-local';
    own.SignalLinks!.Mappings[0].componentAddress = '#new-local'; own.SignalLinks!.Mappings[0].sourceAddress = '#new-leaf';
    own.SignalLinks!.Mappings[1].componentAddress = '#new-local';
    const placed = expected.nodes[1].extras.realvirtual;
    const patches = placed.AssetOverrides!.byAddress as Record<string, typeof patch>;
    // Full-document destinations outside p cannot stay under p: Phase 2 must move
    // these containers. Keeping a full #new-leaf here would resolve as p#new-leaf.
    patches['#leaf'] = { X: { Target: ref('#new-local') } };
    placed.PlacementMeta!.signalMappings[0].sourceAddress = '#new-local';
    // Dictionary key order is also preserved by the pure rewriter.
    const expectedBase = { [key('#new-leaf')]: 3, [key('p#gone')]: 8, 'yard.rate': 10 };
    scene.PlanningScenarios.scenarios.Base = expectedBase;
    expect(JSON.stringify(result.document)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(document)).toBe(before);
    expect(result.orphaned.map(site => site.reason ?? site.address).sort()).toEqual(['p#gone', 'selection-missing']);
    expect(result.notRewritable.map(site => site.kind).sort()).toEqual(['macro', 'macro', 'override-key', 'signal-mapping'].sort());
    expect(result.notRewritable.filter(site => site.reason === 'moved-out-of-scope')).toHaveLength(2);
    expect(result.rewritten).toHaveLength(inventory.sites.length - 6);
  });

  it('never guesses legacy values, ambiguous selection hashes or unknown mapping scopes', () => {
    const document: StoredReferenceDocument = { scenes: [{ nodes: [0], extras: { realvirtual: {
      PlanningScenarios: { version: 1, selection: [
        { address: '#x', component: 'Drive', field: 'TargetSpeed' }, { address: '#x', component: 'Drive', field: 'TargetSpeed' },
      ], scenarios: { Base: { [key('#x')]: 1 } } },
    } } }], nodes: [{ extras: { realvirtual: { NodeId: 'p', AssetReference: { assetId: 'part' },
      X: { Old: { type: 'ComponentReference', unresolvedPath: 'Old/Path', reason: 'ambiguous' } },
      AssetOverrides: { byAddress: { '#target': { SignalLinks: { Mappings: [{ componentAddress: '#x', sourceKind: 'internal', sourceAddress: '#local' }] } } } },
    } } }] };
    const result = rewriteStoredReferences(inventoryStoredReferences(document), { '#x': '#new', '#local': '#local' });
    expect(result.orphaned).toContainEqual(expect.objectContaining({ reason: 'selection-ambiguous' }));
    expect(result.notRewritable).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'unresolved-path' }), expect.objectContaining({ kind: 'signal-mapping', scope: null }),
    ]));
  });

  it('renames keys simultaneously without overwriting, including swaps and edited values in moved patches', () => {
    const make = () => ({ nodes: [{ extras: { realvirtual: { NodeId: 'p', AssetReference: { assetId: 'part' }, AssetOverrides: { byAddress: {
      '#a': { X: { Target: ref('#local'), v: 1 } }, '#b': { X: { Target: ref('#local'), v: 2 } },
    } } } } }] });
    const swap = rewriteStoredReferences(inventoryStoredReferences(make()), { 'p#a': 'p#b', 'p#b': 'p#a', '#local': '#new' });
    expect(swap.document.nodes[0].extras.realvirtual.AssetOverrides.byAddress).toEqual({
      '#b': { X: { Target: ref('#new'), v: 1 } }, '#a': { X: { Target: ref('#new'), v: 2 } },
    });
    const input = make(); const collide = rewriteStoredReferences(inventoryStoredReferences(input), { 'p#a': 'p#b' });
    expect(collide.document).toEqual(input); expect(collide.orphaned).toContainEqual(expect.objectContaining({ reason: 'rewrite-key-collision' }));
  });

  it('refuses the whole rewrite on a scenario-key collision, preserving its selection and unrelated mapped fields', () => {
    const document = fixture(); const planning = document.scenes[0].extras.realvirtual.PlanningScenarios;
    planning.scenarios.Base[key('#new-leaf')] = 99; // no selection: an orphan already occupies the destination
    const result = rewriteStoredReferences(inventoryStoredReferences(document), { 'p#leaf': '#new-leaf', '#local': '#new-local' });
    expect(result.document).toEqual(document); expect(result.rewritten).toEqual([]);
    expect(result.orphaned).toContainEqual(expect.objectContaining({ kind: 'planning-value', reason: 'rewrite-key-collision' }));
    expect(result.notRewritable).toContainEqual(expect.objectContaining({ kind: 'planning-selection', reason: 'rewrite-blocked-by-collision' }));
  });

  it('after a real integration maps a nonempty inventory to existing nodes and reverses every address exactly', () => {
    const node = (id: string) => { const n = new Group(); n.name = id; setNodeId(n, id); return n; };
    const root = node('doc'); const p = node('p'); setAssetReference(p, { assetId: 'part' }); const local = node('local'); root.add(p, local);
    local.userData.realvirtual.X = { Target: ref('p#leaf') };
    const part = node('r'); const leaf = node('leaf'); part.add(leaf); leaf.userData.realvirtual.Kinematic = { Parent: { address: '#r' } };
    const metadata = { Variants: { version: 1, active: null, variants: [{ id: 'v', name: 'V', overrides: [{ address: 'p#leaf', component: 'X', field: 'v', value: 1 }] }] },
      PlanningScenarios: { version: 1, selection: [{ address: 'p#leaf', component: 'Drive', field: 'TargetSpeed' }], scenarios: { Base: { [key('p#leaf')]: 2 } } },
      SignalLinks: { Mappings: [{ componentAddress: 'p#leaf', sourceKind: 'internal', sourceAddress: '#local' }] } };
    const snapshot = (tree: Object3D): StoredReferenceDocument => {
      const nodes: Object3D[] = []; tree.traverse(n => nodes.push(n));
      return { nodes: nodes.map(n => ({ children: n.children.map(c => nodes.indexOf(c)), extras: JSON.parse(JSON.stringify(n.userData)) })),
        scenes: [{ nodes: [0], extras: { realvirtual: metadata } }] };
    };
    const before = inventoryStoredReferences(snapshot(root)); expect(before.sites.length).toBeGreaterThan(0);
    const result = integrateReferenceNode({ root, placement: p, payload: part, sourceSha256: 'sha', payloadSha256: '', integratedAt: '2026-11-25', recursive: false });
    const forward = buildForwardMap({ placementId: 'p', recursive: false, content: result.level });
    const inverse = buildInverseMap({ placementId: 'p', recursive: false, content: result.level });
    const rewritten = rewriteStoredReferences(inventoryStoredReferences(snapshot(root)), address => {
      const mapped = forward.map(address); return mapped.unresolved ? undefined : mapped.address;
    });
    const registry = new NodeRegistry(); registry.registerDocument(root);
    const after = inventoryStoredReferences(rewritten.document);
    for (const site of after.sites) if (site.rewritable) {
      const address = parseNodeAddress(site.fullAddress!);
      expect(registry.getNodeByAddress(address.nodeId, address.occurrence), site.id).not.toBeNull();
    }
    const restored = rewriteStoredReferences(after, address => {
      const mapped = inverse.originalOf(address); return mapped.unresolved ? undefined : mapped.address;
    });
    // glTF node indices change on insertion; the tuple's owner is its stable NodeId.
    // Compare ALL original-document sites, including valid/local ones, as a full list.
    const existingOwners = new Set(before.sites.flatMap(site => site.owner.nodeId ? [site.owner.nodeId] : []));
    const tuple = (site: typeof before.sites[number]) => JSON.stringify([site.owner.nodeId ?? 'document', site.owner.block,
      site.owner.component, site.owner.field, site.owner.key, site.kind, site.address]);
    const originalSites = inventoryStoredReferences(restored.document).sites.filter(site => !site.owner.nodeId || existingOwners.has(site.owner.nodeId));
    expect(originalSites.map(tuple).sort()).toEqual(before.sites.map(tuple).sort());
    expect(identityIdOf(p)).toBe('p'); expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });
  for (const kind of ['variant', 'planning-selection'] as const) it(`refuses a ${kind} moving onto an unchanged entry`, () => {
    const entry = (address: string) => ({ address, component: 'Drive', field: 'TargetSpeed', value: 1 });
    const block = kind === 'variant' ? { Variants: { version: 1, variants: [{ id: 'v', overrides: [entry('p#x'), entry('#destination')] }] } }
      : { PlanningScenarios: { version: 1, selection: [entry('p#x'), entry('#destination')], scenarios: {} } };
    const document = { scenes: [{ extras: { realvirtual: block } }], nodes: [] };
    const before = JSON.stringify(document);
    const result = rewriteStoredReferences(inventoryStoredReferences(document), { 'p#x': '#destination' });
    expect(result.rewritten).toEqual([]); expect(result.document).toBe(document);
    expect(JSON.stringify(document)).toBe(before);
    expect(result.orphaned).toContainEqual(expect.objectContaining({ kind, reason: 'rewrite-target-collision' }));
  });

  it('inventories Group and Kinematic prefixes in explicit unresolvedPath form', () => {
    const document = { nodes: [{ extras: { realvirtual: { Group: { GroupNamePrefix: { unresolvedPath: 'Old/Part' } },
      Kinematic: { GroupNamePrefix: { unresolvedPath: 'Old/Axis' } } } } }] };
    const sites = inventoryStoredReferences(document).sites;
    expect(sites).toHaveLength(2);
    expect(sites.every(site => site.kind === 'legacy-prefix' && site.reason === 'legacy-path' && !site.rewritable && site.location.at(-1) === 'unresolvedPath')).toBe(true);
  });

});
