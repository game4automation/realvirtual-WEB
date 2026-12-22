// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * Customer report FABRIKAM (viewer 6.9.1), the exact command sequence: a parametric
 * component placed in this session, `layout.setParams`, then `layout.remove`,
 * then the save. The save bakes `materialise(log)`; the Values op of the removed
 * placement used to survive in the overlay and the bake refused the document with
 * `NodeNotFoundError: <root>/<placement>/<family node>`.
 *
 * Harness: the production planner commands, document executor and parametric
 * rebuild (as planner-setparams-paused); the save half is the real bake against
 * the layout's base bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../src/core/engine/rv-scene-loader';
import { setupPlanner, internals, flush, GLB_ENTRY, type PlannerHarness } from './_layout-planner-async-harness';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { computeCodeHash } from '../src/core/engine/rv-parametric-hash';
import { parametricPlacementGate } from '../src/core/engine/rv-parametric-consent';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { RvDocument } from '../src/core/ops/rv-document';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import type { RvOp, RvPrimitiveOp, RvSceneOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { clearDeferredPlacements, familiesOfPlacement } from '../src/plugins/layout-planner/planner-parametric';
import { clearDeferredRegenerations } from '../src/core/editor/rv-parametric-regenerate';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { _resetCodeConsentForTests, registerCodeConsentHost } from '../src/core/project/rv-code-consent';
import { registerLocalInputUrl } from '../src/core/engine/rv-script-trust';
import { materialise, placementOwnerOf, resolvePlacementOwner } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getProblems } from '../src/core/hmi/problems-store';
import { RV_NODE_ID_KEY } from '../src/core/engine/rv-node-id';

const sceneStore = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => sceneStore.value }));

const CODE = `function generate(v) { return { instances: [{ part: 'Body', name: 'Body',
  positionMm: [v.L, 0, 0] }], nodes: [], messages: [] }; }`;
let codeHash = '', bakedHash = '';
function asset(): Group {
  const root = new Group(); root.name = 'Wall';
  const family = new Group(); family.name = 'Family';
  family.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Runtime: 'Sandbox',
    Code: CODE, CodeHash: codeHash, BakedInputHash: bakedHash, Values: { L: 100 },
    Params: [{ Name: 'L', Type: 'number', Unit: 'mm', Default: 100 }] } };
  setNodeId(family, 'fabrikam-family');
  const parts = new Group(); parts.name = '_Parts';
  const body = new Mesh(new BoxGeometry(10, 10, 10), new MeshStandardMaterial()); body.name = 'Body';
  parts.add(body);
  const generated = new Group(); generated.name = '_Generated'; generated.add(body.clone());
  family.add(parts, generated); root.add(family); return root;
}

let harness: PlannerHarness | undefined, offHost: (() => void) | undefined;
let releaseLocal: (() => void) | undefined;
beforeEach(async () => {
  localStorage.removeItem('rv-layout-autosave'); _resetCodeConsentForTests();
  await clearCadGlbCache(); codeHash = await computeCodeHash(CODE);
  bakedHash = (await resolveFamilyInputs(asset().children[0])).inputHash;
});
afterEach(async () => {
  clearDeferredPlacements(); clearDeferredRegenerations(); offHost?.(); offHost = undefined;
  harness?.plugin.setActive(false); harness?.plugin.placements.clearDocument(); harness = undefined;
  setActiveEditTarget(null); sceneStore.value = null; _resetCodeConsentForTests();
  releaseLocal?.(); releaseLocal = undefined;
  vi.restoreAllMocks(); await clearCadGlbCache();
});

async function boot(opts: { stamped?: boolean } = {}) {
  const h = harness = setupPlanner();
  Object.assign(h.viewer, { runtime: { state: 'paused', desControl: null } });
  Object.defineProperty(h.viewer, 'simTime', { get: () => 0, configurable: true });
  const viewer = h.viewer as unknown as RVViewer;
  // Swaps read the production selection snapshot, including its resolved nodes.
  const selectionSnapshot = h.viewer.selectionManager.getSnapshot;
  h.viewer.selectionManager.getSnapshot = () => {
    const snapshot = selectionSnapshot();
    return { ...snapshot, nodes: snapshot.selectedPaths.flatMap(path => {
      const node = h.viewer.registry.getNode(path); return node ? [node] : [];
    }) };
  };
  const lookup = h.viewer.getPlugin.getMockImplementation();
  h.viewer.getPlugin.mockImplementation(((id: string) => id === 'layout-planner' ? h.plugin : lookup?.(id)) as never);
  // Keep the local project URL registered through placement, rebuild and undo.
  const glbUrl = URL.createObjectURL(new Blob([await objectToGlb(asset())]));
  const unregister = registerLocalInputUrl(glbUrl);
  releaseLocal = () => { unregister(); URL.revokeObjectURL(glbUrl); };
  const entry = { ...GLB_ENTRY, glbUrl };
  const cache = new ModelCache({ parseAsync: async () => ({ scene: asset() }) } as unknown as GLTFLoader, {
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
    canRunParametricGenerator: parametricPlacementGate(viewer),
  });
  h.plugin.placements.setModelCache(cache);
  h.plugin.store.addCatalogDirect('test://fabrikam', { version: '1.0', name: 'FABRIKAM', entries: [entry] });
  await internals(h.plugin)._catalogsLoaded; await flush();
  const ctx = { viewer };
  // plan-2599: `stamped` = the stamping hook the real SceneStore gives its scene document.
  const doc = new RvDocument({ id: 'fabrikam', name: 'FABRIKAM', mode: 'scene',
    ...(opts.stamped ? { placementOwnerOf: (op: RvPrimitiveOp) => resolvePlacementOwner(op, viewer.registry) } : {}), executor: {
    applyForward: (op, before) => applyForward(op as RvSceneOp, ctx, before), applyInverse: op => applyInverse(op as RvSceneOp, ctx),
  } });
  sceneStore.value = { applyOp: doc.applyOp.bind(doc), withTransaction: doc.withTransaction.bind(doc) };
  const registry = new CommandRegistry(); ensurePlannerCommandsRegistered(registry);
  offHost = registerCodeConsentHost('script');
  const run = (id: string, args: Record<string, unknown>) => registry.execute(id, args, { viewer, origin: 'mcp' });
  return { h, viewer, doc, run, entry };
}

/** What the save does with the log: bake `materialise(ops)` into the layout's base bytes. */
async function bakeLog(w: Awaited<ReturnType<typeof boot>>): Promise<void> {
  await bakeNodes(w);
}

/** plan-2599: the same bake, returning the saved file's glTF nodes. */
async function bakeNodes(w: Awaited<ReturnType<typeof boot>>, ops: readonly RvOp[] = w.doc.ops): Promise<Array<Record<string, unknown>>> {
  const base = new Group(); base.name = 'Layout';
  const out = await bakeIntoGlb(await objectToGlb(base), materialise(ops), makeRegistryBakeResolver(w.viewer.registry!, []));
  return (parseGlbChunks(out.glb).json as { nodes?: Array<Record<string, unknown>> }).nodes ?? [];
}

describe('FABRIKAM 6.9.1: layout.setParams, then layout.remove of a placement added this session, then save', () => {
  it('the save bakes without NodeNotFoundError and the removed placement leaves no edit behind', async () => {
    const w = await boot();
    const id = await w.h.plugin.placeComponent(w.entry, [0, 0, 0]);
    await w.doc.runExclusive(async () => {});
    const root = w.h.plugin.getPlacedRootById(id)!;
    const rootPath = w.viewer.registry!.getPathForNode(root)!;
    const familyPath = w.viewer.registry!.getPathForNode(familiesOfPlacement(root)[0].node)!;
    expect(familyPath.startsWith(`${rootPath}/`), 'precondition: the family node lives in the placement').toBe(true);

    const set = await w.run('layout.setParams', { id, values: { L: 4321 } });
    expect(set, JSON.stringify(set)).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(Object.keys(materialise(w.doc.ops).overlay.nodes), 'precondition: setParams recorded the Values op').toContain(familyPath);

    expect(await w.run('layout.remove', { id })).toMatchObject({ ok: true, value: { removed: [id] } });
    expect(w.h.plugin.getPlacedRootById(id)).toBeFalsy();

    await expect(bakeLog(w)).resolves.toBeUndefined();
    const m = materialise(w.doc.ops);
    expect(Object.keys(m.overlay.nodes).filter((p) => p === rootPath || p.startsWith(`${rootPath}/`))).toEqual([]);
    expect(m.placements).toEqual([]);
  });

  it('undo of the remove restores the placement and its Values op; redo removes both', async () => {
    const w = await boot();
    const id = await w.h.plugin.placeComponent(w.entry, [0, 0, 0]);
    await w.doc.runExclusive(async () => {});
    const familyPath = w.viewer.registry!.getPathForNode(familiesOfPlacement(w.h.plugin.getPlacedRootById(id)!)[0].node)!;
    const set = await w.run('layout.setParams', { id, values: { L: 4321 } });
    expect(set, JSON.stringify(set)).toMatchObject({ ok: true });
    expect(await w.run('layout.remove', { id })).toMatchObject({ ok: true });

    await w.doc.undo(); await flush(50);
    await vi.waitFor(() => expect(w.h.plugin.getPlacedRootById(id)).toBeTruthy());
    expect(materialise(w.doc.ops).overlay.nodes[familyPath]?.ParametricComponent?.Values).toEqual({ L: 4321 });
    await vi.waitFor(() => expect(familiesOfPlacement(w.h.plugin.getPlacedRootById(id)!)[0].node
      .userData.realvirtual.ParametricComponent.Values).toEqual({ L: 4321 }));

    await w.doc.redo(); await flush(50);
    expect(w.h.plugin.getPlacedRootById(id)).toBeFalsy();
    await expect(bakeLog(w)).resolves.toBeUndefined();
    expect(materialise(w.doc.ops).overlay.nodes[familyPath]).toBeUndefined();
  });
});

// ─── plan-2599: the exact customer commands, with the owner stamp of the real scene document ───

describe('plan-2599: layout.place -> layout.setParams -> layout.remove -> save, undo/redo, save again, reopen (stamped)', () => {
  type GltfNode = Record<string, unknown> & { extras?: { realvirtual?: Record<string, unknown> } };
  const refNode = (nodes: GltfNode[], id: string): GltfNode | undefined =>
    nodes.find((n) => n.extras?.realvirtual?.[RV_NODE_ID_KEY] === id);
  const overridden = (nodes: GltfNode[]): GltfNode[] => nodes.filter((n) => n.extras?.realvirtual?.AssetOverrides !== undefined);
  const flat = (ops: readonly RvOp[]): RvPrimitiveOp[] => ops.flatMap((o) => (o.kind === 'composite' ? o.ops : [o]) as RvPrimitiveOp[]);

  it('undoes and redoes the 70th distinct value and reopens the saved layout', async () => {
    const w = await boot({ stamped: true });
    const ids: string[] = [];
    for (let i = 0; i < 70; i++) {
      const id = await w.h.plugin.placeComponent(w.entry, [i, 0, 0]);
      ids.push(id);
      await w.doc.runExclusive(async () => {});
      const result = await w.run('layout.setParams', { id, values: { L: 200 + i } });
      expect(result).toMatchObject({ ok: true, value: { status: 'applied' } });
    }
    // The test viewer re-opens the cache key per opening, so live variants are retired from the
    // cache stats; the byte/count accounting is covered in parametric-hall-layout.test.ts.
    const last = () => familiesOfPlacement(w.h.plugin.getPlacedRootById(ids[69])!)[0].node;
    const beforeUndo = last();
    await w.doc.undo();
    await vi.waitFor(() => {
      expect(last()).not.toBe(beforeUndo);
      expect(last().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 });
    });
    const beforeRedo = last();
    await w.doc.redo();
    await vi.waitFor(() => {
      expect(last()).not.toBe(beforeRedo);
      expect(last().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 269 });
    });
    const noLimit = () => expect(getProblems().filter(p => p.code === 'parametric-variant-budget')).toEqual([]);
    noLimit();
    const base = new Group(); base.name = 'Layout';
    const { glb } = await bakeIntoGlb(await objectToGlb(base), materialise(w.doc.ops), makeRegistryBakeResolver(w.viewer.registry!, []));
    const { createTestViewer } = await import('./helpers/create-test-viewer');
    const reopened = await createTestViewer('webgl');
    try {
      const loader = { loadAsync: async () => ({ scene: asset() }) } as unknown as GLTFLoader;
      const cache = new ModelCache(loader, { pickPort: () => createPickBuildPort({ createWorker: () => null }) });
      const placements = reopened.viewer.placements;
      placements.setModelCache(cache);
      // Saved references omit session blob URLs. Supply the catalog's current URL on reopen.
      const resolve = placements.resolveBaked.bind(placements);
      vi.spyOn(placements, 'resolveBaked').mockImplementation((ref, opts) =>
        resolve(ref.catalogId === w.entry.id ? { ...ref, url: w.entry.glbUrl } : ref, opts));
      await reopened.viewer.loadModel('hall.glb', { data: glb.slice().buffer as ArrayBuffer });
      await reopened.viewer.whenSceneReady();
      expect(reopened.viewer.placements.progress).toMatchObject({ materialized: 70, missing: 0 });
      const lengths: number[] = [];
      reopened.viewer.currentModelRoot!.traverse(n => {
        const values = n.userData.realvirtual?.ParametricComponent?.Values;
        if (values) lengths.push(values.L);
      });
      expect(lengths.sort((a, b) => a - b)).toEqual(ids.map((_, i) => 200 + i));
      noLimit();
    } finally { reopened.dispose(); }
  }, 20_000);

  it('the setParams writes carry the placement id; remove saves clean; undo saves the concrete Values; redo clean; the reopened log folds the same', async () => {
    const w = await boot({ stamped: true });
    const placed = await w.run('layout.place', { catalogId: GLB_ENTRY.id, x: 0, y: 0, z: 0 });
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
    const id = (placed as unknown as { value: { id: string } }).value.id;
    await w.doc.runExclusive(async () => {});
    const root = w.h.plugin.getPlacedRootById(id)!;
    const family = familiesOfPlacement(root)[0].node;
    const familyPath = w.viewer.registry!.getPathForNode(family)!;

    const set = await w.run('layout.setParams', { id, values: { L: 4321 } });
    expect(set, JSON.stringify(set)).toMatchObject({ ok: true, value: { status: 'applied' } });
    // The parametric rebuild ran on the live family.
    await vi.waitFor(() => expect(familiesOfPlacement(w.h.plugin.getPlacedRootById(id)!)[0].node
      .userData.realvirtual.ParametricComponent.Values).toEqual({ L: 4321 }));
    const writes = flat(w.doc.ops).filter((o) => o.kind === 'setField' && o.nodePath.startsWith(familyPath));
    expect(writes.length, 'setParams booked its Values write').toBeGreaterThan(0);
    for (const write of writes) expect(placementOwnerOf(write), 'stamped with the placement id').toBe(id);

    const before = w.doc.opCount;
    expect(await w.run('layout.remove', { id })).toMatchObject({ ok: true, value: { removed: [id] } });
    expect(w.doc.opCount, 'layout.remove is one history step').toBe(before + 1);
    expect(w.h.plugin.getPlacedRootById(id)).toBeFalsy();

    // Save, and save again from the same log: no NodeNotFoundError, nothing of the placement left.
    for (let i = 0; i < 2; i++) {
      const nodes = await bakeNodes(w) as GltfNode[];
      expect(refNode(nodes, id)).toBeUndefined();
      expect(overridden(nodes)).toEqual([]);
    }

    // Undo: the placement and its Values come back; the save holds exactly that address, field and value.
    await w.doc.undo(); await flush(50);
    await vi.waitFor(() => expect(w.h.plugin.getPlacedRootById(id)).toBeTruthy());
    const undone = await bakeNodes(w) as GltfNode[];
    const byAddress = (refNode(undone, id)?.extras?.realvirtual?.AssetOverrides as { byAddress?: Record<string, Record<string, Record<string, unknown>>> } | undefined)?.byAddress;
    expect(byAddress, 'the restored placement carries its override').toBeTruthy();
    expect(Object.keys(byAddress!)).toEqual(['#fabrikam-family']);
    expect(byAddress!['#fabrikam-family'].ParametricComponent.Values).toEqual({ L: 4321 });
    expect(overridden(undone)).toHaveLength(1);
    // Reopened from a draft (JSON round trip of the log): the same file.
    const reopenedUndo = JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[];
    expect(materialise(reopenedUndo)).toEqual(materialise(w.doc.ops));
    expect(await bakeNodes(w, reopenedUndo)).toEqual(undone);

    // Redo: gone again, save clean, and a reopened log folds the same.
    await w.doc.redo(); await flush(50);
    expect(w.h.plugin.getPlacedRootById(id)).toBeFalsy();
    const redone = await bakeNodes(w) as GltfNode[];
    expect(refNode(redone, id)).toBeUndefined();
    expect(overridden(redone)).toEqual([]);
    const reopenedRedo = JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[];
    expect(flat(reopenedRedo).filter((o) => o.kind === 'setField' && o.nodePath.startsWith(familyPath)).map(placementOwnerOf))
      .toEqual(writes.map(() => id));
    expect(overridden(await bakeNodes(w, reopenedRedo) as GltfNode[])).toEqual([]);
  });
});
