// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, type Object3D } from 'three';
import '../src/core/engine/rv-drive-simple';
import { collectPlacementNodes } from '../src/core/hmi/scene/rv-scene-glb-read';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetOverrides, setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { integrateReferenceNode, integratedNodeFingerprint, integrationContextOf } from '../src/core/engine/rv-reference-integrate';
import { deriveLevelIds, integrationSourceAddress, type IntegrateContext } from '../src/core/engine/rv-reference-integrate-map';
import { encodeBaseline } from '../src/core/engine/rv-integrated-reference';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { rewriteIntegrationAddresses, type IntegrationAddressContext } from '../src/core/engine/rv-reference-integrate-addresses';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { carryIntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import type { RvIntegrateReferenceOp } from '../src/core/ops/rv-unified-ops';
import { applyBaseSwitchForward } from '../src/core/hmi/scene/scene-base-switch-apply';
import * as sites from '../src/core/engine/rv-stored-reference-sites';
import { componentParamEffectiveKey } from '../src/core/planning/rv-planning-component-params';
import { integrateReferences } from '../src/core/hmi/scene/scene-base-switch-apply';
import type { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import type { IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { fromStoredMapping } from '../src/core/engine/rv-signal-mapping-address';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';

const io = vi.hoisted(() => ({ source: null as unknown, serialise: vi.fn(), store: vi.fn() }));
vi.mock('../src/core/engine/rv-reference-integrate-capture', () => ({
  LIBRARY_PART_CHANGED: 'changed', LIBRARY_PART_UNVERIFIABLE: 'unverifiable',
  createIntegrationCapture: (_instancer: unknown, _recursive: boolean, check: (source: Object3D, visible: Object3D) => void) =>
    async (_ref: unknown, _scope: unknown, visible: Object3D) => { check((io.source as IntegrationSource).tree, visible); return io.source; },
}));
vi.mock('../src/core/hmi/scene/rv-integrate-payload', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/scene/rv-integrate-payload')>();
  io.serialise.mockImplementation(actual.serialisePayload);
  return { ...actual, serialisePayload: (...args: unknown[]) => io.serialise(...args), storePayload: (...args: unknown[]) => io.store(...args) };
});
afterEach(() => { clearAllProblems(); vi.restoreAllMocks(); vi.clearAllMocks(); });
if (typeof (globalThis as { FileReader?: unknown }).FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onload: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    private _finish(value: ArrayBuffer | string): void {
      this.result = value;
      this.onload?.();
      this.onloadend?.();
    }
    readAsArrayBuffer(blob: Blob): void {
      void blob.arrayBuffer().then(b => this._finish(b)).catch(e => this.onerror?.(e));
    }
    readAsDataURL(blob: Blob): void {
      void blob.arrayBuffer()
        .then(b => this._finish(`data:${blob.type};base64,${Buffer.from(b).toString('base64')}`))
        .catch(e => this.onerror?.(e));
    }
  }
  (globalThis as { FileReader?: unknown }).FileReader = NodeFileReader;
}

const ref = (address: string) => ({ type: 'ComponentReference', address });
const key = (address: string) => componentParamEffectiveKey(address, 'Drive', 'TargetSpeed')!;
const rv = (node: Object3D): Record<string, any> => node.userData.realvirtual;
function node(id: string, extras: Record<string, unknown> = {}): Group {
  const n = new Group(); n.name = id; n.userData.realvirtual = extras; setNodeId(n, id); return n;
}
function fixture() {
  const root = node('doc', { idVersion: 1 });
  const p = node('p'); setAssetReference(p, { assetId: 'part' }); setPlacementMeta(p, {});
  const q = node('q'); setAssetReference(q, { assetId: 'other' }); setPlacementMeta(q, {});
  const other = node('other', { X: { Target: ref('p#leaf') }, Kinematic: { Parent: { address: 'p#leaf' } }, Source: { ThisObjectAsMU: 'TemplateName' } });
  setAssetOverrides(q, { byAddress: { '#foreign': { X: { Peer: ref('p#leaf') } } } });
  setAssetOverrides(p, { byAddress: { '#leaf': { Drive: { TargetSpeed: 42 }, X: { Peer: ref('p#leaf') } } } });
  root.add(p, q, other);
  const tree = node('r'); tree.add(node('leaf', { Drive: { TargetSpeed: 1 }, Drive_Simple: { Forward: null, Backward: null } }));
  const source: IntegrationSource = { tree, key: 'part', sourceSha256: 'sha', scope: null, sources: {}, inner: {} };
  carryIntegrationSource(source); io.source = source; io.store.mockResolvedValue('memory');
  const ops: RvIntegrateReferenceOp[] = [];
  const registry = new NodeRegistry(); registry.registerDocument(root);
  const held = new Map<string, ArrayBuffer>();
  const applyOp = vi.fn(async (op: RvIntegrateReferenceOp) => { await applyBaseSwitchForward(sw, op); ops.push(op); });
  const sw = { viewer: { registry, currentModelRoot: root, currentModelScope: null,
      getSignatureState: () => 'none', getPlugin: () => undefined,
      placements: { keyOf: (r: { catalogId: string }) => r.catalogId,
        instanceOf: () => ({ baked: { signatureState: 'none', template: tree } }), isPlacementRegistered: () => true } },
    refusalError: () => null, document: { ops }, store: { applyOp }, payloadBytes: new Map(), held,
    prepared: new Map(), integrationProblems: new Map(), preparing: 0, reconcile: vi.fn(),
    effectiveBase: vi.fn(async () => bytesOf(f)), host: { settings: () => null, cancelAutosave: vi.fn() },
    bytesOf: async (id: string) => held.get(id) ?? null, reproject: vi.fn(async () => {}),
    adopt: (id: string, bytes: ArrayBuffer) => held.set(id, bytes),
  } as unknown as SceneBaseSwitch;
  const f = { root, p, q, other, tree, source, sw, ops, applyOp };
  return f;
}
function snapshot(root: Object3D): sites.StoredReferenceDocument {
  const nodes: Object3D[] = []; root.traverse(n => nodes.push(n));
  return JSON.parse(JSON.stringify({ scenes: [{ nodes: [0], name: 'doc', extras: root.userData }],
    nodes: nodes.map(n => ({ name: n.name, children: n.children.map(c => nodes.indexOf(c)), extras: n.userData })) }));
}
async function bytesOf(f: ReturnType<typeof fixture>): Promise<ArrayBuffer> {
  const chunks = parseGlbChunks(await objectToGlb(f.root));
  const blocks = ['Variants', 'PlanningScenarios', 'Macros', 'Connections'];
  const scene = (chunks.json.scenes as any[])[0]; scene.extras = { realvirtual: { idVersion: 1 } };
  for (const block of blocks) if (rv(f.root)[block] !== undefined) scene.extras.realvirtual[block] = rv(f.root)[block];
  for (const n of chunks.json.nodes as any[]) if (n.extras?.realvirtual?.NodeId === 'doc') {
    for (const block of blocks) delete n.extras.realvirtual[block];
  }
  return rebuildGlbWithJson(chunks).buffer as ArrayBuffer;
}
async function bakeFixture(f: ReturnType<typeof fixture>, ids = ['p'], recursive = false, inventoryOf?: typeof sites.inventoryStoredReferences) {
  const payload = await io.serialise(f.tree);
  const { payloadResolver } = await import('../src/core/hmi/scene/rv-integrate-payload');
  const op: RvIntegrateReferenceOp = { id: 'marker', ts: 1, schemaV: 1, kind: 'integrateReference', integratedAt: '2026-11-25', recursive,
    references: ids.map(id => ({ address: `#${id}`, payloadSha256: payload.sha256, sourceSha256: 'sha' })) };
  const before = await bytesOf(f);
  const result = await bakeIntoGlb(before, materialise([op]), makeRegistryBakeResolver(f.sw.viewer.registry!), {
    integratePayload: payloadResolver(new Map([[payload.sha256, payload.bytes]])), integrationInventory: inventoryOf,
  });
  return { bytes: result.glb, document: parseGlbChunks(result.glb).json, before };
}
function insert(f: ReturnType<typeof fixture>, p = f.p): IntegrationAddressContext {
  const result = integrateReferenceNode({ root: f.root, placement: p, payload: f.tree, source: f.source,
    sourceSha256: 'sha', payloadSha256: '', integratedAt: '2026-11-25', recursive: false });
  return { placementId: p.name, placementName: p.name, recursive: false, content: result.level };
}
const variant = (address: string, component = 'Drive', field = 'TargetSpeed') => ({ address, component, field, value: 2 });
function addInner(f: ReturnType<typeof fixture>): void {
  const b = node('b'); setAssetReference(b, { assetId: 'inner' }); f.tree.add(b);
  const inner = node('br'); inner.add(node('deep', { Drive: { TargetSpeed: 1 } }));
  f.source.inner.b = { tree: inner, key: 'inner', sourceSha256: 'sha-inner', scope: null, sources: {}, inner: {} };
}

/** No override or document address can mask a signal move with a later rewrite. */
function baselineFixture() {
  const f = fixture();
  setAssetOverrides(f.p, { byAddress: {} }); setAssetOverrides(f.q, { byAddress: {} });
  rv(f.other).X.Target = ref('#other'); rv(f.other).Kinematic.Parent = { address: '#other' };
  return f;
}
function loadedBaseline(nodes: ReadonlyMap<string, Object3D>, context: IntegrateContext): string {
  const ids = deriveLevelIds(context.placementId, context.content);
  const originalId = new Map([...ids].map(([source, derived]) => [derived, source]));
  const toSource = integrationSourceAddress(context);
  return encodeBaseline(context.content.sourceIds.map(sourceId => {
    const n = nodes.get(ids.get(sourceId)!)!;
    const merged = context.content.rootMergesWithPlacement && sourceId === context.content.contentRootSourceId;
    const parentId = n.parent ? identityIdOf(n.parent) : null;
    return integratedNodeFingerprint(n, merged || !parentId ? null : originalId.get(parentId) ?? null, merged, toSource);
  }));
}
async function bakeWithoutAddressChanges(f: ReturnType<typeof fixture>, recursive = false) {
  let beforeRewrite: sites.StoredReferenceDocument | undefined;
  const baked = await bakeFixture(f, ['p'], recursive, (document, options) => {
    beforeRewrite = structuredClone(document);
    return sites.inventoryStoredReferences(document, options);
  });
  const loaded = await parseGlbSubtree(baked.bytes.buffer.slice(baked.bytes.byteOffset, baked.bytes.byteOffset + baked.bytes.byteLength) as ArrayBuffer);
  const nodes = new Map<string, Object3D>(); loaded.traverse(n => { const id = identityIdOf(n); if (id) nodes.set(id, n); });
  const sources = (baked.document.scenes as any[])[0].extras.realvirtual.IntegratedSources;
  const context = integrationContextOf(nodes.get('p')!, sources);
  expect(beforeRewrite).toBeDefined();
  expect(rewriteIntegrationAddresses(beforeRewrite!, [{ ...context, placementName: 'p' }]).changedNodeIds.size,
    'The final address pass must not repair or hide a stale signal-move baseline').toBe(0);
  return { ...baked, loaded, nodes, sources, context };
}

describe('marker-wide integration addresses', () => {
  it('rewrites component/path/override values, folds keys, preserves names and covers ALL variants/scenario hashes and signal scopes through the real bake', async () => {
    const f = fixture();
    f.tree.add(node('socket', { AssetSocket: { Accepts: [] }, AssetReference: { assetId: 'old-tool' } }));
    rv(f.p).AssetOverrides.byAddress['#socket'] = { AssetReference: { assetId: 'document-tool' } };
    rv(f.root).Variants = { version: 1, active: 'active', variants: ['active', 'inactive'].map(id => ({ id, overrides: [variant('p#leaf')] })) };
    rv(f.root).PlanningScenarios = { version: 1, selection: [variant('p#leaf')], scenarios: { Base: { [key('p#leaf')]: 7, [key('p#orphan')]: 8 } } };
    rv(f.root).Macros = [{ name: 'one', steps: [{ args: { target: 'p#leaf', again: 'p#leaf' } }] }, { name: 'two', steps: [{ args: { valueJson: JSON.stringify(ref('p#leaf')) } }] }];
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', sourceKind: 'internal', sourceAddress: 'p#leaf', signal: 'PLC.Name' }] });
    rv(f.other).SignalLinks = { Mappings: [{ componentAddress: 'p#leaf', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', signal: 'PLC.Name' }] };
    const before = JSON.stringify(f.root.toJSON());
    const result = await bakeFixture(f);
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
    const output = result.document as any; const blocks = output.scenes[0].extras.realvirtual;
    expect(blocks.Variants.variants.map((v: any) => v.overrides[0].address)).toEqual([`#${d('p', 'leaf')}`, `#${d('p', 'leaf')}`]);
    expect(blocks.PlanningScenarios.selection[0].address).toBe(`#${d('p', 'leaf')}`);
    expect(blocks.PlanningScenarios.scenarios.Base).toEqual({ [key(`#${d('p', 'leaf')}`)]: 7, [key('p#orphan')]: 8 });
    expect(blocks.Macros).toEqual(rv(f.root).Macros);
    expect(getProblems()).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'integration-planning-value-orphaned' }),
      expect.objectContaining({ code: 'integration-macros-unchanged', detail: expect.stringContaining('2 saved macro(s)') }),
    ]));
    const orphan = getProblems().find(p => p.code === 'integration-planning-value-orphaned')!;
    expect(orphan.detail).toContain('Base'); expect(orphan.detail).not.toContain('component.a');
    const nodes = output.nodes.map((n: any) => n.extras.realvirtual);
    expect(nodes.find((n: any) => n.NodeId === 'p').AssetOverrides).toBeUndefined();
    expect(nodes.find((n: any) => n.NodeId === d('p', 'leaf'))).toMatchObject({ SignalLinks: { Mappings: [{ componentAddress: `#${d('p', 'leaf')}`, sourceAddress: `#${d('p', 'leaf')}`, signal: 'PLC.Name' }] } });
    expect(nodes.find((n: any) => n.NodeId === d('p', 'leaf'))).toMatchObject({ Drive: { TargetSpeed: 42 } });
    expect(nodes.find((n: any) => n.NodeId === d('p', 'socket'))).toMatchObject({ AssetSocket: { Accepts: [] }, AssetReference: { assetId: 'document-tool' } });
    expect(nodes.find((n: any) => n.NodeId === 'other')).toMatchObject({ Source: { ThisObjectAsMU: { unresolvedPath: 'TemplateName' } }, Kinematic: { Parent: { address: `#${d('p', 'leaf')}` } } });
    expect(nodes.find((n: any) => n.NodeId === 'q').AssetOverrides.byAddress['#foreign'].X.Peer.address).toBe(`#${d('p', 'leaf')}`);
    const active = sites.inventoryStoredReferences(result.document).sites.filter(s => s.kind !== 'macro');
    expect(active.every(s => !s.fullAddress?.startsWith('p#') && !s.fullAddress?.startsWith('p/'))).toBe(true);
  });

  it('builds ONE injected inventory for a real references[] marker with two occurrences and unique ids', async () => {
    const f = fixture(); setAssetReference(f.q, { assetId: 'part' }); setAssetOverrides(f.q, { byAddress: {} });
    const count = vi.fn();
    const inventoryOf: typeof sites.inventoryStoredReferences = (document, options) => { count(); return sites.inventoryStoredReferences(document, options); };
    const result = await bakeFixture(f, ['p', 'q'], false, inventoryOf);
    expect(count).toHaveBeenCalledTimes(1);
    const ids = (result.document.nodes as any[]).map(n => n.extras.realvirtual.NodeId);
    expect(new Set(ids).size).toBe(ids.length); expect(ids).toContain(d('p', 'leaf')); expect(ids).toContain(d('q', 'leaf'));
  });

  it('preflights the real bake once and reuses exactly those bytes with one payload per source', async () => {
    const f = fixture(); setAssetReference(f.q, { assetId: 'part' }); setAssetOverrides(f.q, { byAddress: {} });
    expect(collectPlacementNodes(f.root).map(entry => entry.placement.id)).toEqual(['p', 'q']);
    await integrateReferences(f.sw, ['p', 'q'], { all: true });
    expect(f.sw.effectiveBase).toHaveBeenCalledTimes(1); // a second bake would ask for the base again
    expect(io.serialise).toHaveBeenCalledTimes(1); expect(io.store).toHaveBeenCalledTimes(1);
    expect(f.ops).toHaveLength(1); expect(f.ops[0]).toMatchObject({ references: [{ address: '#p' }, { address: '#q' }] });
    expect(f.sw.reproject).toHaveBeenCalledWith(await f.sw.bytesOf(f.ops[0].id), []);
  });

  it('rewrites p/b addresses to the remaining inner occurrence', async () => {
    const f = fixture(); const b = node('b'); setAssetReference(b, { assetId: 'inner' }); f.tree.add(b);
    rv(f.other).X.Target = ref('p/b#deep');
    const result = await bakeFixture(f);
    const other = (result.document.nodes as any[]).find(n => n.extras.realvirtual.NodeId === 'other');
    expect(other.extras.realvirtual.X.Target.address).toBe(`${d('p', 'b')}#deep`);
  });

  it('rewrites p/b addresses through the recursively integrated inner map', async () => {
    const f = fixture(); addInner(f); rv(f.other).X.Target = ref('p/b#deep');
    const { document } = await bakeFixture(f, ['p'], true);
    const other = (document.nodes as any[]).find(n => n.extras.realvirtual.NodeId === 'other');
    expect(other.extras.realvirtual.X.Target.address).toBe(`#${d(d('p', 'b'), 'deep')}`);
  });

  it('keeps an exact legacy path outside the integrated subtree and refuses an unprovable one', () => {
    const f = fixture(); rv(f.other).Group = { GroupNamePrefix: 'doc/other' };
    const context = insert(f); const document = snapshot(f.root);
    expect(() => rewriteIntegrationAddresses(document, [context])).not.toThrow();
    const unknown = structuredClone(document) as any;
    unknown.nodes.find((n: any) => n.extras.realvirtual.NodeId === 'other').extras.realvirtual.Group.GroupNamePrefix = 'old-part/leaf';
    const before = JSON.stringify(unknown);
    expect(() => rewriteIntegrationAddresses(unknown, [context])).toThrow(expect.objectContaining({ code: 'integration-legacy-path' }));
    expect(JSON.stringify(unknown)).toBe(before);
  });

  for (const withMappings of [false, true]) it(`loaded baked nodes match Baseline, mappings=${withMappings}, older archives and Binding stay opaque`, async () => {
    const f = fixture();
    if (withMappings) {
      f.tree.add(node('sig', { PLCOutputBool: { Name: 'Run', Status: { Value: true } } }));
      setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', componentPath: 'stale/path', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', sourceKind: 'internal', sourceAddress: 'p#sig', signal: 'PLC.Run' }] });
    }
    rv(f.other).IntegratedReference = { Binding: 'old opaque binding', Baseline: '12345678' };
    // The original loaded-node baseline, independently before serialisation/rewrite.
    const trial = fixture();
    if (withMappings) {
      trial.tree.add(node('sig', { PLCOutputBool: { Name: 'Run', Status: { Value: true } } }));
      setPlacementMeta(trial.p, { signalMappings: [{ componentAddress: '#leaf', componentPath: 'stale/path', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', sourceKind: 'internal', sourceAddress: 'p#sig', signal: 'PLC.Run' }] });
    }
    const context = insert(trial); const original = rv(trial.p).IntegratedReference;
    const { bytes } = await bakeFixture(f);
    const loaded = await parseGlbSubtree(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const nodes = new Map<string, Object3D>(); loaded.traverse(n => { const id = identityIdOf(n); if (id) nodes.set(id, n); });
    const archive = rv(nodes.get('p')!).IntegratedReference;
    const expected = encodeBaseline(context.content.sourceIds.map(id => {
      const merged = id === 'r'; const n = nodes.get(merged ? 'p' : d('p', id))!;
      return integratedNodeFingerprint(n, merged ? null : 'r', merged, integrationSourceAddress(context));
    }));
    expect(archive.Baseline).toBe(expected);
    if (!withMappings) expect(archive.Baseline).toBe(original.Baseline);
    else expect(archive.Baseline).not.toBe(original.Baseline);
    expect(archive.Binding).toBe(original.Binding);
    expect(rv(nodes.get('other')!).IntegratedReference).toEqual({ Binding: 'old opaque binding', Baseline: '12345678' });
    if (withMappings) expect(rv(nodes.get(d('p', 'leaf'))!).SignalLinks.Mappings[0].componentPath).toBeUndefined();
  });

  it('includes an external-source SignalLinks move in Baseline with no address rewrite', async () => {
    const withoutMapping = baselineFixture(); insert(withoutMapping);
    const unchangedBaseline = rv(withoutMapping.p).IntegratedReference.Baseline;
    const f = baselineFixture();
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', componentPath: 'stale/path', componentType: 'Drive_Simple',
      slot: 'Forward', kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.ExternalRun', enabled: true }] });
    const { nodes, context } = await bakeWithoutAddressChanges(f);
    const leaf = nodes.get(d('p', 'leaf'))!;
    expect(rv(leaf).SignalLinks.Mappings).toEqual([{ componentAddress: `#${d('p', 'leaf')}`, componentType: 'Drive_Simple',
      slot: 'Forward', kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.ExternalRun', enabled: true }]);
    const archive = rv(nodes.get('p')!).IntegratedReference;
    expect(archive.Baseline).toBe(loadedBaseline(nodes, context));
    expect(archive.Baseline).not.toBe(unchangedBaseline);
    const withoutLinks = leaf.clone(false); withoutLinks.parent = leaf.parent; delete rv(withoutLinks).SignalLinks;
    expect(loadedBaseline(new Map(nodes).set(d('p', 'leaf'), withoutLinks), context),
      'Only the moved SignalLinks component changes the baseline').toBe(unchangedBaseline);
  });

  it('refreshes fresh inner and outer baselines after an outer mapping moves to an inner slot owner', async () => {
    const f = baselineFixture(); addInner(f);
    const innerSource = f.source.inner.b;
    rv(innerSource.tree.children[0]).Drive_Simple = { Forward: null, Backward: null };
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: 'b#deep', componentType: 'Drive_Simple', slot: 'Forward',
      kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.InnerRun', enabled: true }] });
    rv(f.other).IntegratedReference = { Binding: 'older opaque binding', Baseline: '12345678' };
    const { nodes, context, sources } = await bakeWithoutAddressChanges(f, true);
    const innerId = d('p', 'b'); const deepId = d(innerId, 'deep');
    expect(rv(nodes.get(deepId)!).SignalLinks.Mappings).toEqual([{ componentAddress: `#${deepId}`, componentType: 'Drive_Simple',
      slot: 'Forward', kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.InnerRun', enabled: true }]);
    const innerContext = integrationContextOf(nodes.get(innerId)!, sources);
    expect(rv(nodes.get(innerId)!).IntegratedReference.Baseline).toBe(loadedBaseline(nodes, innerContext));
    expect(rv(nodes.get('p')!).IntegratedReference.Baseline).toBe(loadedBaseline(nodes, context));
    expect(rv(nodes.get('other')!).IntegratedReference).toEqual({ Binding: 'older opaque binding', Baseline: '12345678' });
  });

  it('maps a part-owned internal SignalLinks source from its own document into the receiving document', async () => {
    const f = baselineFixture();
    const signal = node('own-signal', { PLCOutputBool: { Name: 'Part.AuthoredRun', Status: { Value: true } } }); f.tree.add(signal);
    const mapping: SignalMapping = { componentAddress: '#leaf', componentType: 'Drive_Simple', slot: 'Forward', kind: 'direct-property',
      sourceKind: 'internal', sourceAddress: '#own-signal', signal: 'stale-name-is-not-authority', direction: 'plcOutput', enabled: true };
    rv(f.tree.children[0]).SignalLinks = { Mappings: [mapping] };
    const partRegistry = new NodeRegistry(); partRegistry.registerDocument(f.tree);
    // The loader registers hierarchy paths separately from the document ID index.
    f.tree.traverse(n => partRegistry.registerNode(NodeRegistry.computeNodePath(n), n));
    const partStore = new SignalStore();
    registerSignal(signal, 'PLCOutputBool', rv(signal).PLCOutputBool, partRegistry.getPathForNode(signal)!, partStore, partRegistry);
    expect(fromStoredMapping(mapping, f.tree.children[0], partRegistry, partStore), 'stored addresses resolve through registered source paths')
      .toMatchObject({ componentPath: '.', signal: 'Part.AuthoredRun' });
    const { loaded, nodes } = await bakeWithoutAddressChanges(f);
    const leaf = nodes.get(d('p', 'leaf'))!; const moved = rv(leaf).SignalLinks.Mappings[0] as SignalMapping;
    expect(moved).toMatchObject({ componentAddress: `#${d('p', 'leaf')}`, sourceAddress: `#${d('p', 'own-signal')}` });
    expect(moved.componentPath).toBeUndefined();
    const registry = new NodeRegistry(); registry.registerDocument(loaded);
    loaded.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const store = new SignalStore(); const ownSignal = nodes.get(d('p', 'own-signal'))!;
    registerSignal(ownSignal, 'PLCOutputBool', rv(ownSignal).PLCOutputBool, registry.getPathForNode(ownSignal)!, store, registry);
    const read = fromStoredMapping(moved, leaf, registry, store);
    expect(read).toMatchObject({ componentPath: '.', signal: 'Part.AuthoredRun' });
    expect(read.sourceUnresolved).toBeUndefined();
  });

  it('reports exactly one successful full-bake warning for a stale p#gone override value', async () => {
    const f = fixture();
    setAssetOverrides(f.p, { byAddress: { '#leaf': { X: { Peer: ref('p#gone') } } } });
    const { document } = await bakeFixture(f);
    const leaf = (document.nodes as any[]).find(n => n.extras.realvirtual.NodeId === d('p', 'leaf'));
    expect(leaf.extras.realvirtual.X.Peer.address).toBe('p#gone');
    const warnings = getProblems().filter(p => p.severity === 'warning' && p.detail?.includes('p#gone'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: 'integration-address-unmapped', detail: expect.stringContaining('X.Peer') });
  });

  it('keeps a preexisting dangling document address and folded override value once, with owner/component/field warnings', async () => {
    const f = fixture(); rv(f.other).X.Target = ref('p#missing');
    setAssetOverrides(f.p, { byAddress: { '#leaf': { X: { Peer: ref('p#missing') } } } });
    const { document } = await bakeFixture(f);
    const nodes = document.nodes as any[];
    for (const id of ['other', d('p', 'leaf')]) expect(nodes.find(n => n.extras.realvirtual.NodeId === id).extras.realvirtual.X[id === 'other' ? 'Target' : 'Peer'].address).toBe('p#missing');
    const problems = getProblems().filter(p => p.code === 'integration-address-unmapped');
    expect(problems).toHaveLength(2); expect(problems.every(p => p.severity === 'warning' && /Owner .*X\.(Target|Peer)/.test(p.detail))).toBe(true);
    expect(getProblems().some(p => p.id.includes('override-value'))).toBe(false);
    expect(getProblems().some(p => p.code === 'integration-experiments-unchanged')).toBe(false);
  });

  it('merges distinct source and placement slots on the exact owner, including two placement containers', async () => {
    const f = fixture();
    rv(f.tree.children[0]).SignalLinks = { Mappings: [{ componentAddress: '#leaf', slot: 'Backward', componentType: 'Drive_Simple', kind: 'direct-property', signal: 'part.back' }] };
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', componentPath: 'old/path', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', signal: 'PLC.front' }] });
    rv(f.p).SignalLinks = { Mappings: [] };
    const { document } = await bakeFixture(f);
    const leaf = (document.nodes as any[]).find(n => n.extras.realvirtual.NodeId === d('p', 'leaf')).extras.realvirtual;
    expect(leaf.SignalLinks.Mappings.map((m: any) => m.slot)).toEqual(['Backward', 'Forward']);
    expect(leaf.SignalLinks.Mappings.every((m: any) => m.componentAddress === `#${d('p', 'leaf')}` && m.componentPath === undefined)).toBe(true);
  });

  it('names affected macros, truncates from five, and counts distinct macros even when names repeat', async () => {
    const f = fixture();
    rv(f.root).Macros = ['same', 'same', 'three', 'four', 'five'].map(name => ({ name, steps: [{ args: { address: 'p#leaf' } }] }));
    await bakeFixture(f);
    const detail = getProblems().find(problem => problem.code === 'integration-macros-unchanged')!.detail;
    expect(detail).toContain('5 saved macro(s) (same, same, three, four, ...)');
    expect(detail).not.toContain('five');
  });

  it('does not refuse unrelated duplicate IDs in the pure pass either', () => {
    const f = fixture(); f.root.add(node('independent'), node('independent')); const context = insert(f);
    expect(() => rewriteIntegrationAddresses(snapshot(f.root), [context])).not.toThrow();
  });

  it('ignores an independent, already duplicated NodeId outside both maps', async () => {
    const f = fixture(); f.root.add(node('independent'), node('independent'));
    await expect(bakeFixture(f)).resolves.toBeDefined();
  });

});

const refusals: Array<{ name: string; code: string; recursive?: boolean; slotType?: { component: string; slot: string }; change: (f: ReturnType<typeof fixture>) => void }> = [
  { name: 'variant enabled on the removed component', code: 'integration-variant-target-removed', change: f => {
    rv(f.root).Variants = { version: 1, variants: [{ id: 'inactive-off', overrides: [variant('#p', 'AssetReference', 'enabled')] }] };
  } },
  { name: 'variant assetId through the content-root alias', code: 'integration-variant-target-removed', change: f => {
    rv(f.root).Variants = { version: 1, variants: [{ id: 'replace-part', overrides: [variant('p#r', 'AssetReference', 'assetId')] }] };
  } },
  { name: 'variant on a recursively removed inner AssetReference', code: 'integration-variant-target-removed', recursive: true, change: f => {
    addInner(f); rv(f.root).Variants = { version: 1, variants: [{ id: 'inactive-off', overrides: [variant('p#b', 'AssetReference', 'enabled')] }] };
  } },
  ...['PlacementMeta', 'AssetOverrides'].map(component => ({ name: `variant loses ${component}`, code: 'integration-variant-target-removed', change: (f: ReturnType<typeof fixture>) => {
    rv(f.root).Variants = { version: 1, variants: [{ id: 'inactive-off', overrides: [variant('#p', component, 'field')] }] };
  } })),
  ...['AssetReference', 'PlacementMeta', 'AssetOverrides'].map(component => ({ name: `planning loses ${component}`, code: 'integration-planning-target-removed', change: (f: ReturnType<typeof fixture>) => {
    const selection = variant('#p', component, 'enabled');
    const valueKey = componentParamEffectiveKey('#p', component, 'enabled')!;
    rv(f.root).PlanningScenarios = { version: 1, selection: [selection], scenarios: { Night: { [valueKey]: true } } };
  } })),
  { name: 'dangling source address would bind to a foreign node', code: 'integration-reference-collision', change: f => {
    rv(f.tree.children[0]).X = { Target: ref('#other') };
  } },
  { name: 'Bake throws after collecting an orphan warning, nothing remains', code: 'integration-variant-target-removed', change: f => {
    setAssetOverrides(f.p, { byAddress: { '#absent': { Drive: { TargetSpeed: 2 } } } });
    rv(f.root).Variants = { version: 1, variants: [{ id: 'inactive-off', overrides: [variant('#p', 'AssetReference', 'enabled')] }] };
  } },
  { name: 'GroupNamePrefix path', code: 'integration-legacy-path', change: f => { rv(f.other).Group = { GroupNamePrefix: 'doc/p/leaf' }; } },
  { name: 'Kinematic prefix', code: 'integration-legacy-path', change: f => { rv(f.other).Kinematic.GroupNamePrefix = { path: 'doc/p/leaf' }; } },
  { name: 'variant duplicate targets', code: 'integration-address-collision', change: f => {
    rv(f.root).Variants = { version: 1, variants: [{ id: 'collision', overrides: [variant('p#r'), variant('#p')] }] };
  } },
  { name: 'planning selection duplicate targets', code: 'integration-address-collision', change: f => {
    rv(f.root).PlanningScenarios = { version: 1, selection: [variant('p#r'), variant('#p')], scenarios: {} };
  } },
  { name: 'planning hashed key occupied by an orphan', code: 'integration-address-collision', change: f => {
    rv(f.root).PlanningScenarios = { version: 1, selection: [variant('p#leaf')], scenarios: { Base: { [key('p#leaf')]: 1, [key(`#${d('p', 'leaf')}`)]: 2 } } };
  } },
  { name: 'ambiguous planning selection', code: 'integration-planning-selection-ambiguous', change: f => {
    rv(f.root).PlanningScenarios = { version: 1, selection: [variant('p#leaf'), variant('p#leaf')], scenarios: {} };
  } },
  { name: 'invalid variant version', code: 'integration-address-not-rewritable', change: f => {
    rv(f.root).Variants = { version: 99, variants: [{ id: 'bad', overrides: [variant('p#leaf')] }] };
  } },
  { name: 'placement-root mapping without an address', code: 'integration-signal-mapping-unbindable', change: f => {
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '.', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property' }] });
  } },
  { name: 'same slot from source and placement', code: 'integration-signal-mapping-conflict', change: f => {
    setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property' }] }); rv(f.tree.children[0]).SignalLinks = { Mappings: [{ componentAddress: '#leaf', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property', signal: 'part.signal' }] };
  } },
  { name: 'a scoped container with no unambiguous document relocation', code: 'integration-signal-mapping-unbindable', change: f => {
    rv(f.p).PlacementMeta_1 = { signalMappings: [{ componentAddress: '#leaf', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property' }] };
  } },
  ...[
    { name: 'mapping has only a path', mapping: { componentPath: 'leaf' } },
    { name: 'mapping points outside the card', mapping: { componentAddress: '#missing' } },
    { name: 'root mapping tries to bind a child slot', mapping: { componentAddress: '#r' } },
    { name: 'mapping component type does not own the slot', mapping: { componentAddress: '#leaf', componentType: 'Sensor' } },
  ].map(({ name, mapping }) => ({ name, code: 'integration-signal-mapping-unbindable', change: (f: ReturnType<typeof fixture>) => {
    setPlacementMeta(f.p, { signalMappings: [{ slot: 'Forward', kind: 'direct-property', signal: 'PLC.Run', ...mapping }] });
  } })),
  { name: 'signal duplicate targets', code: 'integration-address-collision', change: f => {
    rv(f.other).SignalLinks = { Mappings: [{ componentAddress: 'p#r', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property' }, { componentAddress: '#p', slot: 'Forward', componentType: 'Drive_Simple', kind: 'direct-property' }] };
  } },
  { name: 'source placement id already duplicated', code: 'integration-address-map-collision', change: f => { f.root.add(node('p')); } },
  { name: 'derived id collides with owned content', code: 'integration-address-map-collision', change: f => { f.root.add(node(d('p', 'leaf'))); } },
  { name: 'source mapping without an identifiable slot', code: 'integration-signal-mapping-unbindable', change: f => {
    rv(f.tree.children[0]).SignalLinks = { Mappings: [{ componentAddress: '#leaf' }] };
  } },
  ...[
    // IsOccupied is the legacy Sensor spelling; today's Sensor schema declares
    // SensorOccupied/SensorNotOccupied. It must not be guessed as either one.
    { owner: 'Sensor', component: 'Sensor', slot: 'IsOccupied' },
    { owner: 'Conveyor', component: 'Conveyor', slot: 'Flow.Run' },
    { owner: 'ConveyorBehavior', component: 'Conveyor', slot: 'Flow.Run' },
    { owner: 'PLCOutputBool', component: 'PLCOutputBool', slot: 'Value' },
  ].map(({ owner, component, slot }) => ({
    name: `refuses runtime-only or legacy slot ${owner}.${slot} with its slot type named`,
    code: 'integration-signal-mapping-unbindable', slotType: { component, slot }, change: (f: ReturnType<typeof fixture>) => {
      rv(f.tree.children[0])[owner] = owner === 'PLCOutputBool' ? { Name: 'RawRun', Status: { Value: true } } : {};
      setPlacementMeta(f.p, { signalMappings: [{ componentAddress: '#leaf', componentType: component, slot,
        kind: 'mapped-signal', sourceKind: 'connect', signal: 'PLC.RuntimeSlot', enabled: true }] });
    },
  })),
];
describe('address refusals precede every cache/payload/marker write', () => {
  for (const test of refusals) it(test.name, async () => {
    const f = fixture(); test.change(f); const before = JSON.stringify(f.root.toJSON());
    const fileBefore = new Uint8Array(await bytesOf(f));
    await expect(bakeFixture(f, ['p'], test.recursive)).rejects.toMatchObject({ code: test.code });
    expect(new Uint8Array(await bytesOf(f))).toEqual(fileBefore); clearAllProblems(); io.serialise.mockClear();
    await expect(integrateReferences(f.sw, ['p'], { recursive: test.recursive })).rejects.toMatchObject({ code: test.code });
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: test.code, severity: 'error' }));
    expect(JSON.stringify(f.root.toJSON())).toBe(before); expect(f.ops).toEqual([]);
    expect(f.applyOp).not.toHaveBeenCalled(); expect(io.store).not.toHaveBeenCalled(); expect(f.sw.payloadBytes.size).toBe(0);
    expect(f.sw.held.size).toBe(0);
    expect(getProblems().filter(p => p.severity === 'warning' && p.id.startsWith('integrate:'))).toEqual([]);
    if (test.code === 'integration-signal-mapping-unbindable') expect(getProblems().find(p => p.code === test.code)?.detail).toMatch(/Signal .*slot .*Unbind/);
    if (test.slotType) {
      const detail = getProblems().find(p => p.code === test.code)!.detail;
      expect(detail).toContain(`component "${test.slotType.component}"`);
      expect(detail).toContain(`slot "${test.slotType.slot}"`);
      expect(detail).toContain('runtime-only or synthetic slots');
    }
    if (test.code === 'integration-variant-target-removed') expect(getProblems().some(p => /inactive-off|replace-part/.test(p.detail ?? ''))).toBe(true);
  });

  it('refuses an unowned scope relocation and duplicate maps without changing JSON', () => {
    const f = fixture(); const context = insert(f); const document = snapshot(f.root) as any;
    const p = document.nodes.find((n: any) => n.extras.realvirtual.NodeId === 'p');
    p.extras.realvirtual.AssetReference = { assetId: 'still-connected' }; p.extras.realvirtual.AssetOverrides = { byAddress: { '#leaf': { X: {} } } };
    const before = JSON.stringify(document);
    expect(() => rewriteIntegrationAddresses(document, [context])).toThrow(expect.objectContaining({ code: 'integration-address-moved-out-of-scope' }));
    expect(JSON.stringify(document)).toBe(before);
    expect(() => rewriteIntegrationAddresses(document, [context, context])).toThrow(expect.objectContaining({ code: 'integration-address-map-collision' }));
    expect(JSON.stringify(document)).toBe(before);
  });

  it('refuses overlapping target IDs from two different address maps without changing JSON', () => {
    const f = fixture(); const context = insert(f); const document = snapshot(f.root);
    const before = JSON.stringify(document);
    const colliding = { ...context, placementId: d('p', 'leaf'), placementName: 'second' };
    expect(() => rewriteIntegrationAddresses(document, [context, colliding])).toThrow(expect.objectContaining({ code: 'integration-address-map-collision' }));
    expect(JSON.stringify(document)).toBe(before); expect(f.ops).toEqual([]);
    expect(io.store).not.toHaveBeenCalled();
  });
});
