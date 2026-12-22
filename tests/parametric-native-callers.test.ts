// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 Phase 2 — every executing entry of a `Runtime: Three` family goes
 * through the opening/key grant decision, a missing gate
 * never runs code, and inspection never runs it (2.8 Nr. 1). The full
 * grant state is explicit and independent of origin. Core only: a counting runner is
 * registered through the Core seam (the real runner is Private and is tested in
 * Private `parametric-native-runner.test.ts`, together with the draft entries).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { carryByteOrigin, type ByteOrigin } from '../src/core/engine/rv-script-trust';
import { buildVariant, resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import { parametricPlacementGate, requireParametricGeneratorConsent } from '../src/core/engine/rv-parametric-consent';
import { applyParametricVariant, bakeParametricVariant, resolveParametricVariant } from '../src/core/engine/rv-parametric-variant';
import { regenerateParametric, rebuildParametricGlb } from '../src/core/editor/rv-parametric-regenerate';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { _resetCodeConsentForTests, answerCodeConsent, pendingCodeConsent, registerCodeConsentHost } from '../src/core/project/rv-code-consent';
import { parametricGeneratedNodeId } from '../src/core/engine/rv-parametric-assembly';

import { nativeEditFixture } from './helpers/native-edit-fixture';
import { nativeByteGlb } from './helpers/native-byte-glb';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { nativeGrants, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';

const CODE = 'function generate(v, parts, THREE, RV) { /* counted by the test runner */ }';
const foreign: ByteOrigin = { originClass: 'foreign-or-unknown', sourceUrl: 'https://foreign.test/m.glb', sourceOrigin: 'https://foreign.test' };
const local: ByteOrigin = { originClass: 'local-input', sourceUrl: null };

let runs = 0;
/** A counting stand-in for the Private runner: one Group "Body" with a Mesh "Plate". */
const runner: NativeRuleRunner = async (input) => {
  runs++;
  const body = new Group(); body.name = 'Body';
  const geometry = new BoxGeometry(Number(input.values.W) / 1000, 0.05, 0.02);
  const material = new MeshStandardMaterial();
  const plate = new Mesh(geometry, material); plate.name = 'Plate'; body.add(plate);
  return { ok: true, roots: [body], parts: new Map<string, Object3D>([['Body', body], ['Plate', plate]]), components: [], messages: [],
    ownedGeometries: [geometry], ownedMaterials: [material], ownedTextures: [], vertices: geometry.getAttribute('position').count,
    uniqueVertices: geometry.getAttribute('position').count, problems: [] };
};

const worlds: Awaited<ReturnType<typeof nativeEditFixture>>[] = [];
async function world(origin: ByteOrigin | null, runtime: 'Three' | 'Sandbox' = 'Three', granted = true) {
  const opened = await nativeEditFixture(nativeByteGlb(CODE, { runtime, patch: json => {
    json.nodes[0].extras.realvirtual.NodeId = 'fam-native';
    Object.assign(json.nodes[0].extras.realvirtual.ParametricComponent.Params[0], { Min: 10, Max: 5000 });
  } }));
  worlds.push(opened);
  const { viewer, family: fam, path } = opened, model = viewer.currentModelRoot!;
  if (origin) carryByteOrigin(model, origin);
  if (granted && runtime === 'Three') nativeGrants.answerConsent(opened.openId, 'session', [await nativeConsentKey('Three', CODE)]);
  vi.spyOn(viewer.features, 'ensureForComponentTypes').mockResolvedValue(undefined);
  registerNativeRuleRunner(runner, 1);
  return { viewer, model, fam, path };
}
const generatedOf = (fam: Object3D) => fam.children.find(c => c.name === '_Generated');

beforeEach(async () => { runs = 0; localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY);
  registerNativeRuleRunner(runner, 1); await __clearDraftStoresForTests(); await clearCadGlbCache(); });
afterEach(() => { for (const opened of worlds.splice(0).reverse()) opened.dispose();
  registerNativeRuleRunner(null); _resetCodeConsentForTests(); vi.restoreAllMocks(); });

describe('plan-2429 callers of Runtime: Three', () => {
  it('editor regeneration: revocation preserves the running opening', async () => {
    const w = await world(local), doc = scratchAssetDocument(w.viewer);
    try {
      expect((await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 200 })).status).toBe('applied');
      expect(runs).toBe(1);
      const before = generatedOf(w.fam);
      expect(before?.getObjectByName('Plate')).toBeTruthy();
      expect(before?.getObjectByName('Body')?.userData).toBeDefined();
      nativeGrants.revokeGrant(await nativeConsentKey('Three', CODE));
      await clearCadGlbCache();
      const off = registerCodeConsentHost('script');
      try {
        const regenerated = await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 300 });
        expect(pendingCodeConsent()).toBeNull();
        expect(regenerated.status).toBe('applied');
        expect(runs).toBe(2);
        expect(generatedOf(w.fam)).not.toBe(before);
      } finally { off(); }
    } finally { doc.dispose(); }
  });

  it('cold replay cache: the CAD provider rebuild requires a key grant', async () => {
    const w = await world(foreign, 'Three', false);
    const cadlink = { File: 'Fam.parametric', Sha256: 'x', Quality: 'param-v2', ImportScaleFactor: 1, ZIsUpVector: false,
      Parametric: { FamilyPath: w.fam.name, Values: { W: 100 } } } as never;
    await expect(rebuildParametricGlb(cadlink, w.model, w.viewer)).rejects.toMatchObject({ code: 'consent-required' });
    expect(runs).toBe(0);
  });

  it('placement: missing opening and unknown keys are refused; a granted key runs', async () => {
    const w = await world(foreign, 'Three', false);
    const prepared = await resolveParametricVariant(w.model, [{ familyNodeId: 'fam-native', values: { W: 400 } }]);
    expect(prepared.families).toHaveLength(1);
    await expect(applyParametricVariant(prepared)).rejects.toMatchObject({ code: 'consent-required' });
    expect(runs).toBe(0);
    // No host gate on the bake job either: refused, marked as a generation failure (base bake is shown).
    await expect(bakeParametricVariant({ prepared, tree: w.model, isCurrent: () => true,
      stats: { generatorRuns: 0, cacheHits: 0, variantBakes: 0 }, abort: () => new Error('aborted'),
      bake: async () => { throw new Error('must not bake'); } })).rejects.toMatchObject({ parametricGenerationFailure: true });
    expect(runs).toBe(0);
    const gate = parametricPlacementGate(w.viewer);
    await expect(applyParametricVariant(prepared, { canRunGenerator: family => gate(family, foreign) })).rejects.toMatchObject({ code: 'consent-required' });
    expect(runs).toBe(0);
    const ok = await world(local);
    const localPrepared = await resolveParametricVariant(ok.model, [{ familyNodeId: 'fam-native', values: { W: 400 } }]);
    const stats = await applyParametricVariant(localPrepared, { canRunGenerator: family => parametricPlacementGate(ok.viewer)(family, local) });
    expect(stats.generatorRuns).toBe(1);
    expect(runs).toBe(1);
  });

  it('a missing opening never executes: buildVariant returns consent-required', async () => {
    const w = await world(local);
    const result = await buildVariant(w.fam, { W: 100 });
    expect(result).toMatchObject({ ok: false, error: { code: 'consent-required' } });
    expect(runs).toBe(0);
  });

  it.each([local, foreign, null])('the same granted key runs independently of byte origin %j', async origin => {
    const w = await world(origin);
    const result = await buildVariant(w.fam, undefined, undefined, false, w.fam,
      { documentOpenId: w.viewer.documentOpenId });
    expect(result.ok).toBe(true); expect(runs).toBe(1);
    if (result.ok) result.dispose();
  });

  it('a token is used once and cannot authorize a different opening', async () => {
    const w = await world(local);
    const token = await requireParametricGeneratorConsent(w.viewer, w.fam);
    const opts = { nativeConsent: token, documentOpenId: w.viewer.documentOpenId };
    const result = await buildVariant(w.fam, undefined, undefined, false, w.fam, opts);
    expect(result.ok).toBe(true);
    if (result.ok) result.dispose();
    expect(await buildVariant(w.fam, undefined, undefined, false, w.fam, opts))
      .toMatchObject({ ok: false, error: { code: 'parametric-generator-refused' } });
    expect(runs).toBe(1);
    const other = await world(local);
    const freshToken = await requireParametricGeneratorConsent(w.viewer, w.fam);
    expect(await buildVariant(other.fam, undefined, undefined, false, other.fam,
      { nativeConsent: freshToken, documentOpenId: other.viewer.documentOpenId }))
      .toMatchObject({ ok: false, error: { code: 'parametric-generator-refused' } });
    expect(runs).toBe(1);
  });

  it('headless refusal ends before answering; a grant alone never schedules execution', async () => {
    const w = await world(local, 'Three', false);
    const key = await nativeConsentKey('Three', CODE);
    const refused = await buildVariant(w.fam, undefined, undefined, false, w.fam,
      { documentOpenId: w.viewer.documentOpenId });
    expect(refused).toMatchObject({ ok: false, error: { code: 'consent-required', keys: [key],
      openId: w.viewer.documentOpenId, requestId: expect.any(String) } });
    // Repeat the refusal: still exactly one Problems entry for this opening.
    await buildVariant(w.fam, undefined, undefined, false, w.fam, { documentOpenId: w.viewer.documentOpenId });
    const { getProblems } = await import('../src/core/hmi/problems-store');
    expect(getProblems().filter(p => p.id === `parametric-generation:consent-required:${w.viewer.documentOpenId}`)).toHaveLength(1);
    nativeGrants.answerConsent(w.viewer.documentOpenId, 'session', [key]);
    await Promise.resolve(); expect(runs).toBe(0);
    const retried = await buildVariant(w.fam, undefined, undefined, false, w.fam,
      { documentOpenId: w.viewer.documentOpenId });
    expect(retried.ok).toBe(true); expect(runs).toBe(1);
    if (retried.ok) retried.dispose();
  });

  it('MCP inspection reports the stored result and never runs the code', async () => {
    const w = await world(local), doc = scratchAssetDocument(w.viewer);
    try {
      await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 150 });
      const before = runs;
      const { McpEditorTools } = await import('../src/plugins/mcp-bridge/rv-mcp-editor-tools');
      const report = JSON.parse(await new McpEditorTools(() => w.viewer).webEditorParametricInspect(w.path, '{"W":900}', true));
      expect(report.runtime).toBe('Three');
      expect(report.generatorSkipped).toMatch(/never run by inspection/);
      expect(report.storedGenerated.names).toEqual(expect.arrayContaining(['Body', 'Plate']));
      expect(runs).toBe(before);
      expect(pendingCodeConsent()).toBeNull();
    } finally { doc.dispose(); }
  });

  it('without a registered runner a Three family is unavailable and keeps its saved result', async () => {
    const w = await world(local), doc = scratchAssetDocument(w.viewer);
    try {
      await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 150 });
      const saved = generatedOf(w.fam);
      registerNativeRuleRunner(null);
      await clearCadGlbCache();
      const out = await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 250 });
      expect(out).toMatchObject({ status: 'failed', error: { code: 'parametric-native-unavailable', message: expect.stringMatching(/unavailable/) } });
      expect(generatedOf(w.fam)).toBe(saved);
    } finally { doc.dispose(); }
  });

  it('generated parts get NodeIds of the family identity', async () => {
    const w = await world(local), doc = scratchAssetDocument(w.viewer);
    try {
      await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 150 });
      const plate = generatedOf(w.fam)!.getObjectByName('Plate')!;
      const { identityIdOf } = await import('../src/core/engine/rv-decode-identity');
      expect(identityIdOf(plate)).toBe(parametricGeneratedNodeId('fam-native', 'Plate'));
    } finally { doc.dispose(); }
  });
});

describe('plan-2429 InputHash', () => {
  it('Sandbox hashes are unchanged by the field; Three adds runtime, runner version and materials', async () => {
    const absent = await world(local, 'Sandbox');
    delete (absent.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>).Runtime;
    const explicit = await world(local, 'Sandbox');
    const native = await world(local, 'Three');
    const h = async (fam: Object3D) => (await resolveFamilyInputs(fam)).inputHash;
    expect(await h(explicit.fam)).toBe(await h(absent.fam));
    const nativeHash = await h(native.fam);
    expect(nativeHash).not.toBe(await h(absent.fam));
    registerNativeRuleRunner(runner, 2);
    expect(await h(native.fam)).not.toBe(nativeHash);
    registerNativeRuleRunner(runner, 1);
    (native.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>).Materials = [{ Name: 'Steel', ContentHash: 'a' }];
    const withMaterial = await h(native.fam);
    (native.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>).Materials = [{ Name: 'Steel', ContentHash: 'b' }];
    expect(await h(native.fam)).not.toBe(withMaterial);
  });
});

describe('fix round Phase 2 — consent bound to the runtime and code that run (finding 2)', () => {
  it('a Sandbox dialog answered after a switch to Three runs nothing', async () => {
    const w = await world(foreign, 'Sandbox'), doc = scratchAssetDocument(w.viewer);
    const off = registerCodeConsentHost('script');
    try {
      const pending = regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 300 });
      await vi.waitFor(() => expect(pendingCodeConsent()?.kind).toBe('script'));
      // While the Sandbox question is open the family becomes a Three family.
      (w.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>).Runtime = 'Three';
      answerCodeConsent(pendingCodeConsent()!.id, true);
      expect(await pending).toMatchObject({ status: 'failed', error: { code: 'parametric-generator-refused' } });
      expect(runs).toBe(0);
    } finally { off(); doc.dispose(); }
  });

});

describe('fix round Phase 2 — real hosts (review: missing tests)', () => {
  it('unapproved placed code (the ModelCache variant path of _Children and placements) runs nothing', async () => {
    const { ModelCache } = await import('../src/core/engine/rv-model-cache');
    const { RVUberMaterial } = await import('../src/core/engine/rv-uber-material');
    const { createPickBuildPort } = await import('../src/core/engine/rv-pick-build-port');
    await import('../src/core/engine/rv-scene-loader');
    const w = await world(local, 'Three', false);
    const uber = new RVUberMaterial(false);
    const asset = async () => { const fresh = await world(null, 'Three', false); return { scene: fresh.model }; };
    const off = registerCodeConsentHost('script');
    const cache = new ModelCache({ loadAsync: asset } as never, { uber: () => uber,
      pickPort: () => createPickBuildPort({ createWorker: () => null }), canRunParametricGenerator: parametricPlacementGate(w.viewer) });
    try {
      await cache.getOrLoadBaked('blob:rv-test/native-placed.glb', undefined, { parametric: [{ familyNodeId: 'fam-native', values: { W: 400 } }] })
        .catch(() => undefined);
      expect(pendingCodeConsent()).toBeNull();
      expect(runs).toBe(0);
    } finally { off(); cache.dispose(); uber.dispose(); }
  });
});
