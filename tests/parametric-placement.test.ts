// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-650 Phase 5 — §9.4 parameters per placement (ModelCache / instancer level).
 *
 *  - Same values → ONE BakedAsset; other values → a second one; values at the
 *    baked default → the BASE bake, no generator run.
 *  - `_Parts` never reaches a bake (base or variant).
 *  - Cold restart: a fresh ModelCache with a warm CAD-GLB cache → 0 generator
 *    runs; with the CAD cache cleared → exactly 1.
 *  - Parallel variants of one asset bake from their own trees; `#split:` × `#param:`.
 *  - An invalidation while a variant generates discards it; retiring the base
 *    retires its variants; the LRU never evicts a referenced variant; the scene
 *    budget refuses with `parametric-variant-budget`.
 *  - The standstill probe refuses a generator run, but not a cache hit.
 *  - The placement sequence: two rapid requests → only the last one is applied.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../src/core/engine/rv-scene-loader';
import { ModelCache, ParametricVariantBudgetError } from '../src/core/engine/rv-model-cache';
import { bakedAssetGeometryBytes } from '../src/core/engine/rv-parametric-variant-budget';
import { FAMILY_ID, initFamily, makeAsset, makeCache, req, uber, URL_KEY } from './helpers/parametric-placement-fixture';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { canonicalJSON, computeCodeHash, sha256Hex } from '../src/core/engine/rv-parametric-hash';
import { getGeneratorRunCount } from '../src/core/engine/rv-parametric-generator';
import { buildVariant, resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { parametricRequestsOf } from '../src/core/engine/rv-parametric-component';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { parametricPlacementGate } from '../src/core/engine/rv-parametric-consent';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import { allocateDocumentOpenId } from '../src/core/engine/rv-document-open';
import { closeNativeOpening } from '../src/core/project/rv-native-opening-lifecycle';
import { nativeGrants } from '../src/core/project/rv-native-grants';
import { setTrustedCodeSources } from '../src/core/project/rv-trusted-code-sources';
import { _resetCodeConsentForTests, registerCodeConsentHost, pendingCodeConsent } from '../src/core/project/rv-code-consent';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { CONSENT_FAMILY_ID, CONSENT_GENERATOR, consentFamilyAsset } from './helpers/parametric-consent-fixture';

const embeddedTrust = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('../src/core/engine/rv-build-trusted-code', () => ({ BUILD_TRUSTED_CODE_KEYS: embeddedTrust.keys }));

import { applyParametricVariant, PROBLEM_VARIANT_BUDGET, resolveParametricVariant } from '../src/core/engine/rv-parametric-variant';
import { getCadGlb } from '../src/core/import/rv-cad-glb-cache';
import { BLUEPRINT_RESOURCE_MARKER, getBlueprintExecutor, registerBlueprintExecutor, type BlueprintExecutor } from '../src/core/engine/rv-parametric-blueprint';
import { putCadGlb } from '../src/core/import/rv-cad-glb-cache';

vi.mock('../src/core/import/rv-cad-glb-cache', { spy:true });
const offsetCode = `function generate(v) {
  return {blueprint:{version:1,parts:[{name:"Wall",positionMm:[0,0,0]}],data:{p:[0,0,v.L,0]},ops:[
    {op:"offset",id:"rail",path:"p",delta:2},{op:"extrude",into:"Wall",shape:"rail",height:10}
  ]}};
}`;
// The public integration harness uses the existing provider port. Core validates
// the real QuickJS plan before this stand-in can allocate or export anything.
const wallExecutor: BlueprintExecutor = (bp,{unitsPerMm}) => {
  const wall = new Group(); wall.name = 'Wall';
  const geometry = new BoxGeometry(bp.data!.p[2]*unitsPerMm,10*unitsPerMm,4*unitsPerMm);
  const material = new MeshStandardMaterial();
  wall.add(new Mesh(geometry,material));
  return {ok:true,roots:[wall],parts:new Map([['Wall',wall]]),ownedMaterials:[material],ownedGeometries:[geometry],vertices:24};
};

function names(root: Object3D): string[] {
  const out: string[] = [];
  root.traverse((n) => out.push(n.name));
  return out;
}

function familyValues(asset: BakedAsset): Record<string, unknown> | undefined {
  let v: Record<string, unknown> | undefined;
  asset.template.traverse((n) => {
    const pc = n.userData?.realvirtual?.ParametricComponent as { Values?: Record<string, unknown> } | undefined;
    if (pc) v = pc.Values;
  });
  return v;
}

beforeAll(initFamily);

beforeEach(async () => { await clearCadGlbCache(); });
afterEach(async () => { await clearCadGlbCache(); });

describe('parametricRequestsOf', () => {
  it('reads byNodeId[*].ParametricComponent.Values, sorted, ignores the rest', () => {
    expect(parametricRequestsOf(null)).toEqual([]);
    expect(parametricRequestsOf({
      byNodeId: {
        b: { ParametricComponent: { Values: { L: 1 } } },
        a: { ParametricComponent: { Values: { L: 2 } }, Drive: { Speed: 1 } },
        c: { Drive: { Speed: 3 } },
      },
    })).toEqual([{ familyNodeId: 'a', values: { L: 2 } }, { familyNodeId: 'b', values: { L: 1 } }]);
  });
});


it('reuses a persisted legacy blueprint on a fresh page and fails before consent on a provider-less miss', async () => {
  const previous = getBlueprintExecutor();
  vi.stubGlobal('__RV_RELEASED_GATES__',[]);
  registerBlueprintExecutor(wallExecutor);
  try {
    const tree = makeAsset(false), family = tree.children[0];
    const pc = family.userData.realvirtual.ParametricComponent;
    pc.Code = `function generate(v) {
      return {blueprint:{version:1,parts:[{name:"Wall",positionMm:[0,0,0]}],data:{p:[0,0,v.L,0]},
        ops:[{op:"box",into:"Wall",dimsMm:{x:v.L,y:10,z:4}}]}};
    }`;
    pc.CodeHash = await computeCodeHash(pc.Code);
    family.getObjectByName('_Generated')!.userData[BLUEPRINT_RESOURCE_MARKER] = pc.CodeHash;
    // Seed only persistent bytes. No placement or editor run has seen this hash.
    const variant = await buildVariant(family,{L:220,N:2});
    if (!variant.ok) throw Error(variant.error.message);
    try { await putCadGlb(variant.inputs.inputHash,'param-v2',await objectToGlb(variant.root),'parametric'); }
    finally { variant.dispose(); }
    const canRunGenerator = vi.fn(() => false);
    const request = async (L: number) => applyParametricVariant(await resolveParametricVariant(tree,req({L})),{canRunGenerator});
    const runs = getGeneratorRunCount();
    expect(await request(220)).toEqual({cacheHits:1,generatorRuns:0});
    expect(family.getObjectByName('Wall')).toBeDefined();
    registerBlueprintExecutor(null);
    await expect(request(230)).rejects.toMatchObject({code:'blueprint-unavailable'});
    expect(canRunGenerator).not.toHaveBeenCalled();
    expect(getGeneratorRunCount()).toBe(runs);
  } finally { registerBlueprintExecutor(previous); vi.unstubAllGlobals(); }
});

it('keeps baked offset geometry and revalidates warm and cold placement variants behind a closed gate', async () => {
  const previous = getBlueprintExecutor();
  const executor = vi.fn(wallExecutor);
  registerBlueprintExecutor(executor);
  vi.stubGlobal('__RV_RELEASED_GATES__',['parametric.shapeOps']);
  const tree = makeAsset(false), family = tree.children[0];
  const pc = family.userData.realvirtual.ParametricComponent;
  pc.Code = offsetCode; pc.CodeHash = await computeCodeHash(offsetCode);
  const request = async (L: number) => applyParametricVariant(await resolveParametricVariant(tree,[{familyNodeId:FAMILY_ID,values:{L}}]));
  try {
    await request(200);
    const hash = pc.BakedInputHash;
    expect(await getCadGlb(hash,'param-v2','parametric')).toBeTruthy();
    await request(100);
    const old = family.getObjectByName('_Generated');
    vi.stubGlobal('__RV_RELEASED_GATES__',[]);
    let runs = getGeneratorRunCount();
    expect(await request(100)).toEqual({generatorRuns:0,cacheHits:0});
    expect(getGeneratorRunCount()).toBe(runs);
    expect(family.getObjectByName('_Generated')).toBe(old);
    executor.mockClear();
    vi.mocked(putCadGlb).mockClear();
    for (const cold of [false,true]) {
      if (cold) await clearCadGlbCache();
      expect(!!await getCadGlb(hash,'param-v2','parametric')).toBe(!cold);
      await expect(request(200)).rejects.toMatchObject({code:'blueprint-invalid',message:expect.stringContaining('parametric.shapeOps')});
      expect(getGeneratorRunCount()).toBe(++runs);
      expect(family.getObjectByName('_Generated')).toBe(old);
      expect(pc.Values.L).toBe(100);
      expect(executor).not.toHaveBeenCalled();
      expect(putCadGlb).not.toHaveBeenCalled();
    }
  } finally { registerBlueprintExecutor(previous); vi.unstubAllGlobals(); }
});

describe('cold delivered Sandbox placement', () => {
  beforeEach(() => {
    embeddedTrust.keys.length = 0; _resetCodeConsentForTests(); clearAllProblems();
    setTrustedCodeSources([]); setTrustedCodeSources(['https://library.realvirtual.io']);
  });
  afterEach(() => { embeddedTrust.keys.length = 0; _resetCodeConsentForTests(); clearAllProblems(); });

  it.each(['untrusted', 'staged', 'tampered'])('%s bytes settle without a dialog and only the staged exact code generates', async mode => {
    const text = mode === 'tampered' ? CONSENT_GENERATOR.replace('Carriage_', 'CarriagE_') : CONSENT_GENERATOR;
    if (mode !== 'untrusted') embeddedTrust.keys.push(await nativeConsentKey('Sandbox', CONSENT_GENERATOR));
    const bytes = await objectToGlb(await consentFamilyAsset(text));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
    const host = { documentOpenId: 1, currentModelRoot: new Group() };
    const cache = new ModelCache(new GLTFLoader(), { uber: () => uber,
      pickPort: () => createPickBuildPort({ createWorker: () => null }), canRunParametricGenerator: parametricPlacementGate(host) });
    const off = registerCodeConsentHost('script');
    try {
      const base = await cache.getOrLoadBaked(url);
      const runs = getGeneratorRunCount();
      const result = await cache.getOrLoadBaked(url, undefined, {
        parametric: [{ familyNodeId: CONSENT_FAMILY_ID, values: { Carriages: 2 } }],
        parametricRun: { allowConsentDialog: false },
      });
      expect(pendingCodeConsent()).toBeNull();
      expect(getGeneratorRunCount() - runs).toBe(mode === 'staged' ? 1 : 0);
      expect(familyValues(result)).toEqual({ Carriages: mode === 'staged' ? 2 : 1 });
      if (mode === 'staged') {
        expect(result).not.toBe(base); expect(result.triangles).toBeGreaterThan(base.triangles);
        expect(getProblems().some(p => p.code === 'parametric-generator-refused')).toBe(false);
      } else {
        expect(result).toBe(base);
        expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'parametric-generator-refused' })]));
      }
    } finally { off(); cache.dispose(); URL.revokeObjectURL(url); }
  });

  it('automatic consumers in one opening share a job; aborting it never publishes a variant or a late Problem', async () => {
    let enter!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const abort = new AbortController();
    let gates = 0;
    const cache = makeCache({ canRunParametricGenerator: async () => { gates++; enter(); await finished; return true; } });
    const run = { signal: abort.signal };
    const a = cache.getOrLoadBaked(URL_KEY, undefined, { signal: abort.signal, parametricRun: run, parametric: req({ N: 9 }) });
    const b = cache.getOrLoadBaked(URL_KEY, undefined, { signal: abort.signal, parametricRun: run, parametric: req({ N: 9 }) });
    const rejected = Promise.all([expect(a).rejects.toBeDefined(), expect(b).rejects.toBeDefined()]);
    await entered;
    abort.abort(); clearAllProblems(); await rejected;
    finish();
    await vi.waitFor(() => expect(cache.getBakeStats().inflight).toBe(0));
    expect(gates).toBe(1); expect(cache.getParametricStats().variants).toBe(0); expect(getProblems()).toEqual([]);
    cache.dispose();
  });
});

describe('cold delivered Three placement', () => {
  beforeEach(() => {
    embeddedTrust.keys.length = 0; clearAllProblems();
    setTrustedCodeSources([]); setTrustedCodeSources(['https://library.realvirtual.io']);
  });
  afterEach(() => { embeddedTrust.keys.length = 0; clearAllProblems(); registerNativeRuleRunner(null); });

  it.each(['staged', 'tampered', 'wrong-kind'] as const)('%s native bytes use the content rule through the final runner check', async mode => {
    // Fixed native evidence survives Settings removal; isolate each negative.
    const code = CONSENT_GENERATOR + ` // native placement ${mode}`;
    const text = mode === 'tampered' ? code.replace('Carriage_', 'CarriagE_') : code;
    embeddedTrust.keys.push(await nativeConsentKey(mode === 'wrong-kind' ? 'Sandbox' : 'Three', code));
    const runner = vi.fn<NativeRuleRunner>(async input => {
      const material = new MeshStandardMaterial(), geometry = new BoxGeometry(50, 20, 20);
      const roots = Array.from({ length: Number(input.values.Carriages) }, (_, i) => {
        const mesh = new Mesh(geometry, material); mesh.name = `Carriage_${i}`; mesh.position.x = i * 0.2; return mesh;
      });
      return { ok: true, roots, parts: new Map(roots.map(mesh => [mesh.name, mesh])), components: [], messages: [],
        ownedGeometries: [geometry], ownedMaterials: [material], ownedTextures: [],
        vertices: roots.length * geometry.getAttribute('position').count, uniqueVertices: geometry.getAttribute('position').count, problems: [] };
    });
    registerNativeRuleRunner(runner, 1);
    const tree = await consentFamilyAsset(text), family = tree.children[0];
    family.userData.realvirtual.ParametricComponent.Runtime = 'Three';
    family.userData.realvirtual.ParametricComponent.BakedInputHash = (await resolveFamilyInputs(family)).inputHash;
    const bytes = await objectToGlb(tree), url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
    const openId = allocateDocumentOpenId(), host = { documentOpenId: openId, currentModelRoot: new Group() };
    const cache = new ModelCache(new GLTFLoader(), { uber: () => uber, documentOpenId: () => openId,
      pickPort: () => createPickBuildPort({ createWorker: () => null }), canRunParametricGenerator: parametricPlacementGate(host) });
    try {
      const base = await cache.getOrLoadBaked(url);
      const result = await cache.getOrLoadBaked(url, undefined, { parametric: [{ familyNodeId: CONSENT_FAMILY_ID, values: { Carriages: 2 } }] });
      expect(runner).toHaveBeenCalledTimes(mode === 'staged' ? 1 : 0);
      if (mode === 'staged') {
        expect(runner).toHaveBeenCalledWith(expect.objectContaining({ code, values: { Carriages: 2 } }));
        expect(result).not.toBe(base); expect(result.triangles).toBeGreaterThan(base.triangles);
        expect(nativeGrants.inspectOpening(openId)).toMatchObject({ allowed: [], unanswered: [], requests: [] });
      } else {
        expect(result).toBe(base);
        expect(getProblems().some(p => p.code === 'consent-required')).toBe(true);
      }
      expect(nativeGrants.listGrants()).not.toContain(await nativeConsentKey('Three', text));
    } finally { cache.dispose(); closeNativeOpening(openId); URL.revokeObjectURL(url); }
  });
});

describe('ModelCache parametric variants (§9.4)', () => {
  it('same values share ONE asset, other values get their own, default = the base bake', async () => {
    const cache = makeCache();
    const base = await cache.getOrLoadBaked(URL_KEY);
    const runs0 = getGeneratorRunCount();

    const atDefault = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 100, N: 2 }) });
    expect(atDefault).toBe(base);
    expect(getGeneratorRunCount() - runs0).toBe(0);

    const a1 = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 400, N: 5 }) });
    const a2 = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 400, N: 5 }) });
    // Normalizes to the same values (Step 10) → still the same variant, from the alias.
    const a3 = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 401, N: 5 }) });
    expect(a2).toBe(a1);
    expect(a3).toBe(a1);
    expect(a1).not.toBe(base);
    expect(getGeneratorRunCount() - runs0).toBe(1);

    const b = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 7 }) });
    expect(b).not.toBe(a1);
    expect(getGeneratorRunCount() - runs0).toBe(2);
    expect(familyValues(a1)).toEqual({ L: 400, N: 5 });
    expect(familyValues(b)).toEqual({ L: 100, N: 7 });
    expect(a1.triangles).not.toBe(b.triangles);
    expect(cache.getParametricStats().variants).toBe(2);
  });

  it('_Parts never reaches a bake (base and variant)', async () => {
    const cache = makeCache();
    const base = await cache.getOrLoadBaked(URL_KEY);
    const v = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 4 }) });
    for (const asset of [base, v]) {
      const n = names(asset.template);
      expect(n).toContain('Fam');
      expect(n).not.toContain('_Parts');
      expect(n).not.toContain('ProfileMesh');
      expect(n).not.toContain('RollMesh');
    }
  });

  it('cold restart: warm CAD-GLB cache → 0 generator runs; cleared → exactly 1 (A3)', async () => {
    const first = makeCache();
    await first.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 300 }) });
    first.dispose();

    const runs0 = getGeneratorRunCount();
    const warm = makeCache();
    const v = await warm.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 300 }) });
    expect(getGeneratorRunCount() - runs0).toBe(0);
    expect(warm.getParametricStats().cacheHits).toBe(1);
    expect(familyValues(v)).toEqual({ L: 300, N: 2 });
    warm.dispose();

    await clearCadGlbCache();
    const cold = makeCache();
    await cold.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 300 }) });
    expect(getGeneratorRunCount() - runs0).toBe(1);
    cold.dispose();
  });

  it('parallel variants bake from their own trees; split × param is its own key', async () => {
    const cache = makeCache();
    const [x, y, z] = await Promise.all([
      cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 3 }) }),
      cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 6 }) }),
      cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 3 }) }),
    ]);
    expect(z).toBe(x);
    expect(y).not.toBe(x);
    expect(familyValues(x)).toEqual({ L: 100, N: 3 });
    expect(familyValues(y)).toEqual({ L: 100, N: 6 });
  });

  it('concurrent controlled bakes of one variant keep one asset and dispose the duplicate', async () => {
    let entered = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cache = makeCache({ canRunParametricGenerator: async () => {
      if (++entered === 2) release();
      await gate; return true;
    } });
    const c = cache as unknown as { _bakeTree: (key: string, bakedKey: string, tree: Group,
      epoch: number, current: () => boolean, controlled?: boolean) => Promise<BakedAsset> };
    const bake = c._bakeTree.bind(c), created: BakedAsset[] = [];
    const spy = vi.spyOn(c, '_bakeTree').mockImplementation(async (...args) => {
      const asset = await bake(...args); created.push(asset); return asset;
    });
    try {
      const request = () => cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 8 }),
        parametricRun: { requestedByCommand: true, signal: new AbortController().signal } });
      const [a, b] = await Promise.all([request(), request()]);
      expect(entered).toBe(2); expect(created).toHaveLength(2);
      expect(created[0]).not.toBe(created[1]);
      expect(b).toBe(a); expect(a.disposed).toBe(false);
      expect(created.filter(asset => !asset.disposed)).toEqual([a]);
      expect(created.filter(asset => asset.disposed)).toHaveLength(1);
      expect(cache.getParametricStats().variants).toBe(1);
      expect(cache.bakeCount).toBe(1);
    } finally { spy.mockRestore(); cache.dispose(); }
    expect(created.every(asset => asset.disposed)).toBe(true);
  });

  it('an invalidation while the variant generates discards it; retiring the base retires its variants', async () => {
    const cache = makeCache();
    const pending = cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 9 }) });
    cache.invalidate(URL_KEY);
    await expect(pending).rejects.toThrow(/aborted/);
    expect(cache.getParametricStats().variants).toBe(0);

    const v = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 9 }) });
    v.acquire(); // a live neighbour instance
    cache.invalidate(URL_KEY);
    expect(v.retired).toBe(true);
    expect(v.disposed).toBe(false); // freed only at refcount 0
    expect(cache.getParametricStats().variants).toBe(0);
  });

  it('LRU per asset never evicts a referenced variant; the budget refuses (F16)', async () => {
    const cache = makeCache({ parametricLimits: { perAsset: 2, budget: 3 } });
    const live = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 1 }) });
    live.acquire();
    await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 3 }) });
    await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 4 }) });
    // perAsset 2: the idle N=3 went, the live N=1 stayed.
    expect(cache.getParametricStats().variants).toBe(2);
    expect(live.disposed).toBe(false);
    const again = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 1 }) });
    expect(again).toBe(live);

    // Budget 3 with every variant referenced → refused by code.
    const v4 = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 4 }) });
    v4.acquire();
    const v5 = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 5 }) });
    v5.acquire();
    await expect(cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 6 }) }))
      .rejects.toMatchObject({ code: 'parametric-variant-budget' });
  });

  it('counts shared chunk and keep geometry once, including indices', () => {
    const geometry = new BoxGeometry(), keep = new BoxGeometry();
    const asset = { chunks: [{ geometry }, { geometry }], keep: [{ mesh: { geometry } }, { mesh: { geometry: keep } }] };
    const bytes = 24 * (3 + 3 + 2) * 4 + 36 * 2;
    expect(bakedAssetGeometryBytes(asset as unknown as BakedAsset)).toBe(2 * bytes);
    geometry.dispose(); keep.dispose();
  });

  it('refuses another referenced variant by bytes, leaving the base and live values intact', async () => {
    const limits = { budgetBytes: 1024 * 1024 };
    const cache = makeCache({ parametricLimits: limits });
    const base = await cache.getOrLoadBaked(URL_KEY);
    const live = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 3 }) });
    live.acquire();
    try {
      const usedBytes = bakedAssetGeometryBytes(live);
      const budgetBytes = usedBytes + bakedAssetGeometryBytes(base) - 1;
      limits.budgetBytes = budgetBytes;
      expect(cache.getParametricStats()).toMatchObject({ variantBytes: usedBytes, budgetBytes, variants: 1 });
      await expect(cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 4 }) })).rejects.toMatchObject({
        code: PROBLEM_VARIANT_BUDGET, usedBytes, budgetBytes, variants: 1,
        message: expect.stringMatching(/already use .* MB of .* MB.*Reuse values/),
      });
      expect(live.retired).toBe(false);
      expect(familyValues(live)).toEqual({ L: 100, N: 3 });
      expect(cache.peekBaked(URL_KEY)).toBe(base);
    } finally { live.release(); cache.dispose(); }
  });

  it('evicts idle variants by bytes and forgets their sizes on retirement', async () => {
    const limits = { budgetBytes: 1024 * 1024 };
    const cache = makeCache({ parametricLimits: limits });
    const load = (L: number) => cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L }) });
    const live = await load(200);
    live.acquire();
    try {
      const idle = await load(300);
      limits.budgetBytes = bakedAssetGeometryBytes(live) + bakedAssetGeometryBytes(idle);
      const next = await load(400);
      expect(idle.disposed).toBe(true);
      expect(live.retired).toBe(false);
      expect(cache.getParametricStats()).toMatchObject({
        variants: 2, variantBytes: bakedAssetGeometryBytes(live) + bakedAssetGeometryBytes(next),
      });
      cache.invalidate(URL_KEY);
      expect(cache.getParametricStats()).toMatchObject({ variants: 0, variantBytes: 0 });
    } finally { live.release(); cache.dispose(); }
  });

  it('evicts idle bakes after publication when the base underestimated the new variant', async () => {
    const limits = { budgetBytes: 1024 * 1024 };
    const cache = makeCache({ parametricLimits: limits });
    try {
      const base = await cache.getOrLoadBaked(URL_KEY);
      const idle = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 2, L: 300 }) });
      limits.budgetBytes = bakedAssetGeometryBytes(base) + bakedAssetGeometryBytes(idle);
      const next = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 12 }) });
      expect(idle.disposed).toBe(true);
      expect(next.disposed).toBe(false);
      expect(cache.getParametricStats()).toMatchObject({ variants: 1, variantBytes: bakedAssetGeometryBytes(next) });
      expect(bakedAssetGeometryBytes(next)).toBeGreaterThan(limits.budgetBytes);
    } finally { cache.dispose(); }
  });

  it('charges in-flight bakes at the base size before admitting another variant', async () => {
    let entered!: () => void, release!: () => void;
    const atGate = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const limits = { budgetBytes: 0 };
    const cache = makeCache({ parametricLimits: limits, canRunParametricGenerator: async () => {
      entered(); await gate; return true;
    } });
    limits.budgetBytes = bakedAssetGeometryBytes(await cache.getOrLoadBaked(URL_KEY));
    const first = cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 4 }) });
    await atGate;
    try {
      await expect(cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 5 }) }))
        .rejects.toMatchObject({ code: 'parametric-variant-budget', variants: 1, usedBytes: limits.budgetBytes });
    } finally { release(); }
    const asset = await first;
    expect(asset.disposed).toBe(false);
    expect(cache.getParametricStats().variantBytes).toBeGreaterThan(limits.budgetBytes);
    cache.dispose();
  });

  it('aliases identical outputs of distinct input hashes within the same base only', async () => {
    const cache = makeCache({}, () => {
      const tree = makeAsset();
      const pc = tree.children[0].userData.realvirtual.ParametricComponent;
      pc.Params = [...pc.Params, { Name: 'Unused', Type: 'int', Default: 0 }];
      return tree;
    });
    const load = (Unused: number, url = URL_KEY) =>
      cache.getOrLoadBaked(url, undefined, { parametric: req({ L: 250, Unused }) });
    try {
      const a = await load(1);
      expect(await load(2)).toBe(a);
      // A different raw request normalizes to the second hash and uses its variant alias.
      expect(await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 251, Unused: 2 }) })).toBe(a);
      expect(cache.getParametricStats()).toMatchObject({ variants: 1, variantBakes: 2, variantBytes: bakedAssetGeometryBytes(a) });
      expect(await load(2, URL_KEY + '-other')).not.toBe(a);
      cache.invalidate(URL_KEY);
      expect(a.disposed).toBe(true);
      expect(await load(2)).not.toBe(a);
    } finally { cache.dispose(); }
  });

  it('keeps the original document variant keys for small layouts', async () => {
    const cache = makeCache();
    try {
      for (const L of [120, 250, 400]) {
        const { inputHash } = await resolveFamilyInputs(makeAsset().children[0], { L, N: 2 });
        const hash = (await sha256Hex(canonicalJSON([[FAMILY_ID, inputHash]]))).slice(0, 32);
        const asset = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L }) });
        expect(cache.peekBaked(`${URL_KEY}#param:${hash}`)).toBe(asset);
      }
    } finally { cache.dispose(); }
  });

  it('the standstill probe refuses a generator run, never a cache hit (§2.6a)', async () => {
    let running = true;
    const cache = makeCache({ canRunParametricGenerator: () => !running });
    const runs0 = getGeneratorRunCount();
    const refused = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 8 }) });
    expect(familyValues(refused)).toEqual({ L: 100, N: 2 });
    expect(cache.getParametricStats().aliases).toBe(0);
    expect(getGeneratorRunCount() - runs0).toBe(0);
    running = false;
    await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 8 }) });
    expect(getGeneratorRunCount() - runs0).toBe(1);

    running = true;
    const other = makeCache({ canRunParametricGenerator: () => !running });
    const hit = await other.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ N: 8 }) });
    expect(familyValues(hit)).toEqual({ L: 100, N: 8 });
    expect(getGeneratorRunCount() - runs0).toBe(1);
  });
});

describe('placement sequence (setPlacementParams)', () => {
  it('two rapid requests → only the last one is applied', async () => {
    const { rematerialize } = await import('../src/plugins/layout-planner/planner-parametric');
    const root = makeAsset();
    root.userData._layoutId = 'p1';
    const applied: string[] = [];
    let resolveFirst!: () => void;
    let calls = 0;
    const planner = {
      getPlacedRootById: (id: string) => (id === 'p1' ? root : null),
      rematerializePlacement: async (_id: string, ov: unknown, isCurrent: () => boolean) => {
        calls++;
        if (calls === 1) await new Promise<void>((r) => { resolveFirst = r; });
        if (!isCurrent()) return false;
        applied.push(JSON.stringify(ov));
        return true;
      },
      placements: { modelCache: makeCache() },
    };
    const host = { planner, viewer: { registry: { getAddressForNode: () => "p1#fam-0001" } } } as never;
    const fam = root.children[0];
    (fam.userData.realvirtual.ParametricComponent as { Values: unknown }).Values = { L: 200, N: 2 };
    const first = rematerialize(host, 'p1');
    await Promise.resolve();
    (fam.userData.realvirtual.ParametricComponent as { Values: unknown }).Values = { L: 300, N: 2 };
    const second = rematerialize(host, 'p1');
    expect(calls).toBe(1); // The first bake starts in the first queued microtask.
    resolveFirst();
    expect(await first).toBe('superseded');
    expect(await second).toBe('applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]).toContain('"L":300');
  });
});

describe('placement inspector mask (plan-650 Phase 5 UI)', () => {
  it('routes a family node to its placement record and family path', async () => {
    const { placementTargetOf } = await import('../src/core/hmi/rv-parametric-placement-target');
    const layout = new Group(); layout.name = 'Layout';
    const rec = new Group(); rec.name = 'Conveyor_1'; rec.userData._layoutId = 'p7';
    const mid = new Group(); mid.name = 'Frame';
    const fam = new Group(); fam.name = 'Family';
    layout.add(rec); rec.add(mid); mid.add(fam);
    expect(placementTargetOf(fam)).toEqual({ id: 'p7', family: 'Frame/Family' });
    expect(placementTargetOf(rec)).toEqual({ id: 'p7', family: '' });
    expect(placementTargetOf(layout)).toBeNull();
    expect(placementTargetOf(null)).toBeNull();
    // The planner's lookup wins over a stale record id.
    const planner = { findPlacedAncestor: (n: Object3D) => (n === fam || n === mid ? { id: 'planner-9', root: mid } : null) };
    expect(placementTargetOf(fam, planner)).toEqual({ id: 'planner-9', family: 'Family' });
  });
});

describe('values listener placement id (plan-650 Phase 5 finding)', () => {
  it('asks the planner (findPlacedAncestor) first, falls back to _layoutId', async () => {
    const { handleValuesChanged, placementIdAbove } = await import('../src/plugins/layout-planner/planner-parametric');
    const root = makeAsset();
    root.userData._layoutId = 'stale-record-id';
    const fam = root.children[0];
    expect(placementIdAbove(fam)).toBe('stale-record-id');
    const asked: string[] = [];
    const planner = {
      findPlacedAncestor: (n: Object3D) => (n === fam ? { id: 'planner-42', root } : null),
      getPlacedRootById: (id: string) => { asked.push(id); return null; },
      rematerializePlacement: async () => true,
      placements: { modelCache: makeCache() },
    };
    expect(placementIdAbove(fam, planner)).toBe('planner-42');
    const viewer = {
      registry: { getNode: (p: string) => (p === 'Fam' ? fam : null), getAddressForNode: () => 'planner-42#fam-0001' },
      getPlugin: (id: string) => (id === 'layout-planner' ? planner : null),
    };
    const { parametricStoreFor } = await import('../src/core/editor/rv-parametric-edit-store');
    const store = parametricStoreFor(viewer as never, fam);
    handleValuesChanged(viewer as never, 'Fam');
    expect(store.getSnapshot()).toMatchObject({ busy: true, pending: false });
    await Promise.resolve();
    expect(asked).toEqual(['planner-42']);
  });
});


describe('Phase 0 planner error state', () => {
  it('reports a budget refusal once and clears it after a successful rebuild', async () => {
    const { rematerialize } = await import('../src/plugins/layout-planner/planner-parametric');
    const root = makeAsset();
    const viewer = { registry: { getAddressForNode: () => 'p-budget#fam-0001', getPathForNode: () => 'Fam' } };
    const error = new ParametricVariantBudgetError(498 * 1024 ** 2, 512 * 1024 ** 2, 88, 4096);
    let refuse = true;
    const planner = { getPlacedRootById: () => root, rematerializePlacement: async () => {
      if (refuse) throw error;
      return true;
    } };
    const rebuild = () => rematerialize({ viewer, planner } as never, 'p-budget');
    clearAllProblems();
    expect(await rebuild()).toBe('failed');
    expect(await rebuild()).toBe('failed');
    expect(getProblems()).toEqual([expect.objectContaining({ id: 'parametric-variant-budget:p-budget',
      code: error.code, title: 'Parametric part memory limit reached', detail: error.message })]);
    refuse = false;
    expect(await rebuild()).toBe('applied');
    expect(getProblems()).toEqual([]);
  });

  it('publishes a failed placement bake as an error', async () => {
    const { rematerialize } = await import('../src/plugins/layout-planner/planner-parametric');
    const { parametricStoreFor } = await import('../src/core/editor/rv-parametric-edit-store');
    const root = makeAsset();
    const viewer = { registry: { getAddressForNode: () => 'p-failed#fam-0001', getPathForNode: () => 'Fam' } };
    const planner = {
      getPlacedRootById: () => root,
      rematerializePlacement: async () => { throw new Error('Variant failed'); },
    };
    const store = parametricStoreFor(viewer as never, root.children[0]);
    store.update({ pending: true });
    expect(await rematerialize({ viewer, planner } as never, 'p-failed')).toBe('failed');
    expect(store.getSnapshot()).toMatchObject({ pending: false, busy: false, error: expect.any(String) });
  });
});
