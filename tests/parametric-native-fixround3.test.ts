// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 fix round 3 — the trust findings of the two reviews (C1, T1, T4–T7)
 * and the import rule of the orchestrator, Core only (a counting runner through
 * the Core seam, as in `parametric-native-callers.test.ts`).
 *
 *  - C1: the code the consent token covers is captured once; code swapped while
 *    the materials resolve never runs.
 *  - T1: an `AssetOverrides` record may set `ParametricComponent.Values` only;
 *    regeneration and the editor preview refuse a family in placed content.
 *
 * Native execution now uses explicit opening/key grants. The C1 and T1
 * regression cases remain independent of that admission policy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, type Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { carryByteOrigin, type ByteOrigin } from '../src/core/engine/rv-script-trust';
import { computeCodeHash } from '../src/core/engine/rv-parametric-hash';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { registerNativeRuleRunner, type NativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import * as consent from '../src/core/engine/rv-parametric-consent';
import { registerBlueprintMaterialResolver } from '../src/core/engine/rv-blueprint-materials';
import { applyResolvedOverrideSets } from '../src/core/engine/rv-asset-reference';
import { regenerateParametric } from '../src/core/editor/rv-parametric-regenerate';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { _resetCodeConsentForTests } from '../src/core/project/rv-code-consent';

import { prepareNativeOpening } from './helpers/native-grant-fixture';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { nativeGrants } from '../src/core/project/rv-native-grants';

const CODE_A = 'function generate(v, parts, THREE, RV) { /* A */ }';
const CODE_B = 'function generate(v, parts, THREE, RV) { /* B — swapped in */ }';
const local: ByteOrigin = { originClass: 'local-input', sourceUrl: null };

let codes: string[] = [];
/** Counting stand-in for the Private runner; records the code it was handed. */
const runner: NativeRuleRunner = async (input) => {
  codes.push(input.code);
  const body = new Group(); body.name = 'Body';
  const geometry = new BoxGeometry(0.1, 0.05, 0.02);
  const material = new MeshStandardMaterial();
  const plate = new Mesh(geometry, material); plate.name = 'Plate'; body.add(plate);
  return { ok: true, roots: [body], parts: new Map<string, Object3D>([['Body', body], ['Plate', plate]]), components: [], messages: [],
    ownedGeometries: [geometry], ownedMaterials: [material], ownedTextures: [], vertices: 24, uniqueVertices: 24, problems: [] };
};

function familyExtras(code: string, runtime: 'Three' | 'Sandbox' = 'Three', hash = '') {
  return { ApiVersion: 1, Runtime: runtime, Params: [{ Name: 'W', Type: 'number', Unit: 'mm', Min: 10, Max: 5000, Default: 100 }],
    Values: { W: 100 }, Code: code, CodeHash: hash };
}

async function world(origin: ByteOrigin | null, opts: { placed?: boolean; modelName?: string; code?: string; runtime?: 'Three' | 'Sandbox' } = {}) {
  const scene = new Scene(), model = new Group(); model.name = opts.modelName ?? 'Asset';
  if (origin) carryByteOrigin(model, origin);
  scene.add(model);
  let parent: Object3D = model;
  if (opts.placed) {
    const placement = new Group(); placement.name = 'Placement';
    placement.userData.realvirtual = { AssetReference: { assetId: 'other-asset' } };
    model.add(placement); parent = placement;
  }
  const fam = new Group(); fam.name = 'Fam';
  const code = opts.code ?? CODE_A;
  fam.userData.realvirtual = { ParametricComponent: familyExtras(code, opts.runtime ?? 'Three', await computeCodeHash(code)) };
  setNodeId(fam, 'fam-native');
  parent.add(fam);
  const registry = new NodeRegistry();
  model.traverse(n => { registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n); });
  const listeners = new Map<string, Set<() => void>>();
  const viewer = {
    scene, registry, signalStore: null, transportManager: null, runtime: null, simTime: 0, drives: [],
    get currentModelRoot() { return model; }, currentModelSource: null, currentModelUrl: 'https://cdn.test/models/cell.glb',
    markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {},
    on(event: string, fn: () => void) { const set = listeners.get(event) ?? new Set(); listeners.set(event, set); set.add(fn); return () => { set.delete(fn); }; },
    emit(event: string) { for (const fn of [...(listeners.get(event) ?? [])]) fn(); },
    refitRaycastSubtrees() {}, rebuildIKPaths() {}, getPlugin: () => undefined, buildMeshBvhsAsync() {},
    selectionManager: { select() {} }, onBeforeFrame: () => () => {},
  } as unknown as RVViewer;
  await prepareNativeOpening(viewer, code);
  return { viewer, model, fam, path: NodeRegistry.computeNodePath(fam) };
}

beforeEach(async () => { codes = []; registerNativeRuleRunner(runner, 1); await __clearDraftStoresForTests(); await clearCadGlbCache(); });
afterEach(() => {
  registerNativeRuleRunner(null); _resetCodeConsentForTests(); vi.restoreAllMocks();
  registerBlueprintMaterialResolver(undefined as never);
});

describe('C1 — the consented code is captured once', () => {
  it('code swapped while the materials resolve (after the token check) never runs', async () => {
    const w = await world(local);
    const token = await consent.requireParametricGeneratorConsent(w.viewer, w.fam);
    registerBlueprintMaterialResolver(async (family) => {
      (family.userData.realvirtual.ParametricComponent as Record<string, unknown>).Code = CODE_B;
      return { bindings: [], materials: new Map(), textures: [], missing: [], dispose() {} };
    });
    const variant = await buildVariant(w.fam, { W: 100 }, undefined, false, w.fam, { nativeConsent: token, documentOpenId: w.viewer.documentOpenId });
    expect(codes).not.toContain(CODE_B);
    expect(variant).toMatchObject({ ok: false, error: { code: 'parametric-generator-refused', message: expect.stringMatching(/changed after it was checked/) } });
  });
});

describe('durable revocation during material resolution', () => {
  it('preserves the opening snapshot and its previously minted token', async () => {
    const w = await world(local);
    const token = await consent.requireParametricGeneratorConsent(w.viewer, w.fam);
    const material = new MeshStandardMaterial(), released = vi.spyOn(material, 'dispose');
    registerBlueprintMaterialResolver(async () => {
      nativeGrants.revokeGrant(await nativeConsentKey('Three', CODE_A));
      return { bindings: [], materials: new Map([['Test', material]]), textures: [], missing: [], dispose() { material.dispose(); } };
    });
    const variant = await buildVariant(w.fam, undefined, undefined, false, w.fam,
      { nativeConsent: token, documentOpenId: w.viewer.documentOpenId });
    expect(variant.ok).toBe(true);
    if (variant.ok) variant.dispose();
    expect(codes).toEqual([CODE_A]); expect(released).toHaveBeenCalledOnce();
  });
});

describe('T1 — overrides set Values only; placed content never regenerates in the editor', () => {
  const hit = (target: Object3D, patch: Record<string, unknown>) => ({ target, patch } as never);

  it('an override setting Code/Runtime/Params/Materials/Uses keeps only Values and is reported', async () => {
    const w = await world(local, { placed: true });
    const before = { ...(w.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>) };
    const { getProblems } = await import('../src/core/hmi/problems-store');
    applyResolvedOverrideSets([{ depth: 0, hits: [hit(w.fam, { ParametricComponent: {
      Code: CODE_B, Runtime: 'Three', Params: [], Materials: [{ Name: 'X', ContentHash: 'y' }], Uses: [], PartsRoot: 'Evil', Values: { W: 333 },
    } })] }]);
    const pc = w.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>;
    expect(pc.Code).toBe(before.Code);
    expect(pc.Runtime).toBe(before.Runtime);
    expect(pc.Params).toEqual(before.Params);
    expect(pc.Materials).toBeUndefined();
    expect(pc.PartsRoot).toBeUndefined();
    expect(pc.Values).toEqual({ W: 333 });
    await vi.waitFor(() => expect(getProblems().some(p => p.code === 'override-parametric-field-refused' && /Code/.test(p.detail ?? ''))).toBe(true));
  });

  it('a nested override of a foreign outer asset onto a local inner asset sets no code either', async () => {
    const w = await world(local, { placed: true });
    applyResolvedOverrideSets([
      { depth: 1, hits: [hit(w.fam, { ParametricComponent: { Code: CODE_B } })] },
      { depth: 0, hits: [hit(w.fam, { ParametricComponent: { Runtime: 'Sandbox', Values: { W: 200 } } })] },
    ]);
    const pc = w.fam.userData.realvirtual.ParametricComponent as Record<string, unknown>;
    expect(pc.Code).toBe(CODE_A);
    expect(pc.Runtime).toBe('Three');
    expect(pc.Values).toEqual({ W: 200 });
  });

  it('regenerateParametric (the path of web_editor_parametric_set) refuses a family in placed content and runs nothing', async () => {
    const w = await world(local, { placed: true }), doc = scratchAssetDocument(w.viewer);
    try {
      const out = await regenerateParametric({ viewer: w.viewer, doc }, w.path, { W: 300 });
      expect(out).toMatchObject({ status: 'failed', error: { code: 'parametric-placed-content' } });
      const { McpEditorTools } = await import('../src/plugins/mcp-bridge/rv-mcp-editor-tools');
      const tools = new McpEditorTools(() => w.viewer);
      Object.assign(tools as unknown as Record<string, unknown>, { _ctx: () => ({ viewer: w.viewer, doc }) });
      const mcp = JSON.parse(await tools.webEditorParametricSet(w.path, '{"W":400}'));
      expect(mcp.error).toMatch(/parametric-placed-content/);
      expect(codes).toEqual([]);
    } finally { doc.dispose(); }
  });

  it('the editor preview host refuses a family in placed content before anything runs', async () => {
    const w = await world(local, { placed: true });
    const { setActiveAssetContext } = await import('../src/core/editor/active-asset-store');
    const { createParametricPreviewHost } = await import('../src/core/editor/rv-parametric-preview');
    const doc = scratchAssetDocument(w.viewer);
    const getOrLoadBaked = vi.fn(async () => { throw new Error('must not bake'); });
    Object.assign(w.viewer, { placements: { modelCache: { getOrLoadBaked } } });
    setActiveAssetContext({ viewer: w.viewer, doc });
    const host = createParametricPreviewHost(w.viewer, w.fam, { cancel() {} } as never);
    try {
      await expect(host.calculate({ W: 500 }, new AbortController().signal)).rejects.toMatchObject({ code: 'parametric-placed-content' });
      expect(getOrLoadBaked).not.toHaveBeenCalled();
      expect(codes).toEqual([]);
    } finally { host.close?.(); setActiveAssetContext(null); doc.dispose(); }
  });
});

describe('review 2 — a ModelCache without a gate never runs a Three family', () => {
  it('no canRunParametricGenerator: refused, the base bake is shown, nothing ran', async () => {
    const { ModelCache } = await import('../src/core/engine/rv-model-cache');
    const { RVUberMaterial } = await import('../src/core/engine/rv-uber-material');
    const { createPickBuildPort } = await import('../src/core/engine/rv-pick-build-port');
    await import('../src/core/engine/rv-scene-loader');
    const uber = new RVUberMaterial(false);
    const cache = new ModelCache({ loadAsync: async () => ({ scene: (await world(local)).model }) } as never,
      { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) });
    try {
      await cache.getOrLoadBaked('blob:rv-test/no-gate.glb', undefined, { parametric: [{ familyNodeId: 'fam-native', values: { W: 400 } }] }).catch(() => undefined);
      expect(codes).toEqual([]);
    } finally { cache.dispose(); uber.dispose(); }
  });
});
