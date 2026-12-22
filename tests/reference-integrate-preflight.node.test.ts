// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Applying must finish the real marker bake before any payload/cache write or marker. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, type Object3D } from 'three';
import { setAssetOverrides, setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { integrateReferenceNode } from '../src/core/engine/rv-reference-integrate';
import { canonicalJson } from '../src/core/engine/rv-integrated-reference';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { carryIntegrationSource, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import type { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { integrateReferences } from '../src/core/hmi/scene/scene-base-switch-apply';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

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
afterEach(() => { clearAllProblems(); vi.clearAllMocks(); });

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

const rv = (n: Object3D) => n.userData.realvirtual;
const ref = (address: string) => ({ type: 'ComponentReference', address });
function node(id: string, extras: Record<string, unknown> = {}): Group {
  const n = new Group(); n.name = id; n.userData.realvirtual = extras; setNodeId(n, id); return n;
}
function source(tree: Object3D): IntegrationSource {
  const result: IntegrationSource = { tree, key: `file:${tree.name}`, sourceSha256: `sha:${tree.name}`, scope: null, sources: {}, inner: {} };
  carryIntegrationSource(result); return result;
}
function fixture() {
  const root = node('doc'); const p = node('p'); setAssetReference(p, { assetId: 'part' }); setPlacementMeta(p, {});
  root.add(p, node('doc-other'));
  const tree = node('r'); tree.add(node('x', { X: {} })); const src = source(tree);
  const ops: unknown[] = []; const applyOp = vi.fn(async (op: unknown) => { ops.push(op); });
  const registry = new NodeRegistry(); registry.registerDocument(root);
  const sw = { viewer: { registry, currentModelRoot: root, currentModelScope: null, getSignatureState: () => 'none', getPlugin: () => undefined,
      placements: { keyOf: (ref: { catalogId: string }) => ref.catalogId,
        instanceOf: () => ({ baked: { signatureState: 'none', template: tree } }), isPlacementRegistered: () => true } },
    refusalError: () => null, document: { ops }, store: { applyOp }, payloadBytes: new Map(), held: new Map(),
    prepared: new Map(), integrationProblems: new Map(), preparing: 0, reconcile: vi.fn(),
    host: { settings: () => null, cancelAutosave: vi.fn() }, effectiveBase: async () => {
      const chunks = parseGlbChunks(await objectToGlb(root));
      const sources = rv(root).IntegratedSources;
      (chunks.json.scenes as any[])[0].extras = { realvirtual: { idVersion: 1, ...(sources ? { IntegratedSources: sources } : {}) } };
      for (const node of chunks.json.nodes as any[]) if (node.extras?.realvirtual?.NodeId === 'doc') delete node.extras.realvirtual.IntegratedSources;
      const bytes = rebuildGlbWithJson(chunks); return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    } } as unknown as SceneBaseSwitch;
  io.source = src; io.store.mockResolvedValue('memory');
  return { root, p, src, sw, ops, applyOp, registry };
}
function archived(f: ReturnType<typeof fixture>): Object3D {
  const b = node('b'); setAssetReference(b, { assetId: 'inner' }); f.src.tree.add(b, node('other'));
  setAssetOverrides(b, { byAddress: { '#leaf': { X: { Peer: ref('#other') } } } });
  const inner = node('inner'); inner.add(node('leaf', { X: {} })); const innerSource = source(inner);
  const result = integrateReferenceNode({ root: f.src.tree, placement: b, payload: inner, source: innerSource,
    sourceSha256: innerSource.sourceSha256, payloadSha256: 'old', integratedAt: '2026-11-25', recursive: false });
  f.src.sources = result.sources; return b;
}
const refusals: Array<{ name: string; code: string; change: (f: ReturnType<typeof fixture>) => void }> = [
  { name: 'disabled placement', code: 'integration-disabled-reference', change: f => { rv(f.p).AssetReference.enabled = false; } },
  { name: 'parametric document override', code: 'parametric-reference', change: f => setAssetOverrides(f.p, { byAddress: { '#x': { ParametricComponent: { Values: {} } } } }) },
  { name: 'embedded placement', code: 'integration-already-embedded', change: f => { rv(f.p).AssetReference.embedded = true; } },
  { name: 'missing source fingerprint', code: 'integration-source-hash-missing', change: f => { f.src.sourceSha256 = ''; } },
  { name: 'parametric source', code: 'integration-parametric-content', change: f => { rv(f.src.tree.children[0]).ParametricComponent = { Values: {} }; } },
  { name: 'content-root archive', code: 'integrated-content-root', change: f => { rv(f.src.tree).IntegratedReference = {}; } },
  { name: 'stored signal mapping without an identifiable own slot', code: 'integration-signal-mapping-unbindable', change: f => {
    rv(f.src.tree.children[0]).SignalLinks = { Mappings: [{ componentAddress: '#x' }] };
  } },
  { name: 'missing archived node', code: 'integrated-archive-node-missing', change: f => {
    const b = archived(f); b.children[0].removeFromParent();
  } },
  { name: 'missing archived source list', code: 'integrated-archive-source-list-missing', change: f => {
    const b = archived(f); delete f.src.sources[rv(b).IntegratedReference.SourceSha256];
  } },
  { name: 'invalid archived baseline', code: 'integrated-archive-baseline-invalid', change: f => {
    const b = archived(f); rv(b).IntegratedReference.Baseline = 'invalid-fingerprint';
  } },
  { name: 'added archived node', code: 'integrated-archive-added-node', change: f => { archived(f).add(node('added')); } },
  { name: 'duplicate archived node', code: 'integrated-archive-duplicate-node', change: f => {
    archived(f).add(node(integratedNodeId('b', 'leaf')));
  } },
  { name: 'dangling archived binding', code: 'integrated-archive-binding-unmapped', change: f => {
    const b = archived(f); const binding = JSON.parse(rv(b).IntegratedReference.Binding); binding.overrides.byAddress['#leaf'].X.Peer = ref('#gone');
    rv(b).IntegratedReference.Binding = canonicalJson(binding);
  } },
  { name: 'archived path without original identity', code: 'integrated-archive-legacy-path', change: f => {
    const b = archived(f); const binding = JSON.parse(rv(b).IntegratedReference.Binding); binding.overrides.byAddress['#leaf'].X.Peer = { type: 'ComponentReference', path: 'Old/Path' };
    rv(b).IntegratedReference.Binding = canonicalJson(binding);
  } },
  { name: 'archived signal mappings', code: 'integrated-archive-signal-mapping', change: f => {
    const b = archived(f); const binding = JSON.parse(rv(b).IntegratedReference.Binding); binding.placement = { signalMappings: [{ componentAddress: '#leaf' }] };
    rv(b).IntegratedReference.Binding = canonicalJson(binding);
  } },
  { name: 'incomplete qualifier', code: 'integration-source-scope-incomplete', change: f => {
    f.src.scope = { providerId: 'library-projects', sourceId: 'A' }; const b = node('b', { AssetReference: { assetId: 'inner', providerId: 'library-projects' } }); f.src.tree.add(b);
  } },
  { name: 'source address colliding with the document', code: 'integration-reference-collision', change: f => { rv(f.src.tree.children[0]).X.Target = ref('#doc-other'); } },
  { name: 'document source list conflict', code: 'integration-source-list-conflict', change: f => { rv(f.root).IntegratedSources = { [f.src.sourceSha256]: 'j["wrong"]' }; } },
];

describe('full integration preflight before cache and op', () => {
  for (const test of refusals) it(`refuses ${test.name} with no marker, cache entry or tree/index change`, async () => {
    const f = fixture(); test.change(f);
    const fileBefore = await f.sw.effectiveBase();
    const before = JSON.stringify(f.root.toJSON()); const addresses = f.registry.getRegisteredAddresses().sort();
    await expect(integrateReferences(f.sw, ['p'], {})).rejects.toThrow();
    expect(new Uint8Array((await f.sw.effectiveBase())!)).toEqual(new Uint8Array(fileBefore!));
    expect(getProblems().filter(problem => problem.id.startsWith('integrate:') && problem.severity === 'warning')).toEqual([]);
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: test.code, severity: 'error' }));
    expect(io.serialise).toHaveBeenCalledTimes(1); expect(io.store).not.toHaveBeenCalled(); expect(f.applyOp).not.toHaveBeenCalled();
    expect(f.ops).toEqual([]); expect(f.sw.payloadBytes.size).toBe(0); expect(f.sw.held.size).toBe(0);
    expect(JSON.stringify(f.root.toJSON())).toBe(before); expect(f.registry.getRegisteredAddresses().sort()).toEqual(addresses);
    expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('does not store even the first source when a later placement fails its full trial', async () => {
    const f = fixture(); const q = node('q'); setAssetReference(q, { assetId: 'part' }); setPlacementMeta(q, {}); f.root.add(q); f.registry.registerNodeId(q);
    setAssetOverrides(q, { byAddress: { '#x': { ParametricComponent: { Values: {} } } } });
    const before = JSON.stringify(f.root.toJSON());
    await expect(integrateReferences(f.sw, ['p', 'q'], {})).rejects.toThrow(/parametric/i);
    expect(io.serialise).toHaveBeenCalledTimes(1); expect(io.store).not.toHaveBeenCalled(); expect(f.applyOp).not.toHaveBeenCalled();
    expect(JSON.stringify(f.root.toJSON())).toBe(before); expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('propagates an unexpected TypeError unchanged without reporting a refusal or storing anything', async () => {
    const f = fixture(); const error = new TypeError('unexpected implementation fault');
    Object.defineProperty(rv(f.src.tree), 'Broken', { enumerable: true, get: () => { throw error; } });
    await expect(integrateReferences(f.sw, ['p'], {})).rejects.toBe(error);
    expect(getProblems()).toEqual([]); expect(io.store).not.toHaveBeenCalled(); expect(f.applyOp).not.toHaveBeenCalled();
  });
});
