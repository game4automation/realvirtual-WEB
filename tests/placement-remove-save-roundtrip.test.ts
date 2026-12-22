// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * placement-remove-save-roundtrip.test.ts — plan-753 Phase 3 live-acceptance
 * finding: three `RollConveyor 2m` placed via `web_layout_place`, one removed via
 * `web_layout_remove` (`removed:true`, `web_layout_list` → 2, `web_status.bake
 * .instances` 3→2), then `web_document_save` — and the saved GLB still carried
 * THREE `AssetReference` nodes, including the removed `NodeId`.
 *
 * What the document save actually persists is NOT the layout store and NOT the
 * scene graph: `SceneStore._writeBodyInner` (scene-store.ts:3263) bakes
 * `materialise(this._ops)` — the op log. A placement is in the file iff its
 * `addPlacement` op is not cancelled by a `removePlacement` op
 * (`rv-scene-edits.ts:427-433`).
 *
 * The two removal entry points differ exactly there:
 *
 *  - UI (Delete key / hierarchy menu) → `removeByPaths` → `_removeByPlacementIds`
 *    (index.ts:2866) — tears the scene down AND applies a `removePlacement` op.
 *  - MCP `web_layout_remove` (rv-mcp-scene-tools.ts:562) → `removePlacementById`
 *    (index.ts:3405) — the executor PRIMITIVE ("op forward / undo of add"): scene
 *    + layout store only, no op. The op log keeps the `addPlacement`, so the
 *    next save re-materialises the placement.
 *
 * Both lines predate plan-753 (`git blame`: the MCP tool is 6becdc2d, plan-713,
 * 2026-08-17; the primitive is 9d1f9a07, 2026-07-27), so the failing case below
 * is pinned as `it.fails` — a pre-existing gap, NOT a Phase 3 regression, and
 * not fixed here by design (task rule: pre-existing causes are documented, not
 * patched under plan-753). The green case proves the identical scenario is
 * saved correctly through the op-recording UI path, which is what isolates the
 * cause to the MCP verb's missing op.
 *
 * `getSceneStore()` is replaced by an op RECORDER: the production store's only
 * role in this scenario is to collect ops and hand `materialise(ops)` to the
 * bake — recording them here and driving the very same `materialise` +
 * `bakeIntoGlb` pair keeps the test on the production save path without
 * standing up a workspace, IndexedDB and a project backend.
 *
 * plan-2599 (second half of this file): edits inside a placement added this
 * session, then `layout.remove`, then save — through the REAL SceneStore +
 * RvDocument (the recorder stands aside while `h.real` is set), see the
 * section header below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Group, type Object3D } from 'three';

import {
  setupPlanner,
  internals,
  flush,
  TINY_PNG,
  type PlannerHarness,
} from './_layout-planner-async-harness';
import type { LibraryCatalogEntry } from '../src/plugins/layout-planner/rv-layout-store';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { RV_ASSET_REFERENCE_KEY, getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { RV_NODE_ID_KEY } from '../src/core/engine/rv-node-id';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { placementOwnerOf } from '../src/core/hmi/scene/rv-scene-edits';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlacementCommandsRegistered } from '../src/core/hmi/placement-commands';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { makeSceneComposite, type RvPrimitiveOp, type RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import type { RVViewer } from '../src/core/rv-viewer';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import {
  bootRealLoaderViewer, findByName, innerDataUrl, jsonNodes, outerDataUrl, referenceNode, CELL_REF_NODE_ID, SLIDE_NODE_ID, type Booted,
} from './helpers/nested-placement-fixture';

// ─── Op recorder in place of the SceneStore singleton ───────────────────

const h = vi.hoisted(() => ({
  ops: [] as unknown[],
  /** plan-2599: the real SceneStore while its tests run; null = the op recorder. */
  real: null as unknown,
  bodies: new Map<string, Uint8Array>(),
  revision: 0,
}));

// No importOriginal: the original module's graph imports this module again (a cycle the
// mock factory would wait on forever).
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => {
  // Match the singleton's stable identity, including across delete's pose-commit wait.
  const recorder = {
    applyOp: async (op: unknown) => { h.ops.push(op); },
    withTransaction: async (_label: string, fn: () => Promise<void>) => { await fn(); },
    // `onModelLoaded` installs the splat re-apply listener; nothing to observe here.
    subscribe: () => () => {},
  };
  return { getSceneStore: () => h.real ?? recorder };
});

// plan-2599: the OPFS draft-body store in memory (as in session-placement-edit-remove-save).
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => {
    const glb = h.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
  }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => {
    h.bodies.set(write.sceneId, write.glb);
    return { revision: `rev${++h.revision}`, target: 'opfs' as const };
  }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

// ─── Fixture ────────────────────────────────────────────────────────────

const STABLE_URL = 'https://rv-test.invalid/plan753-rollconveyor-2m.glb';
const CATALOG_URL = 'test://plan753-remove-save';
const AUTOSAVE_KEY = 'rv-layout-autosave';

const ROLL_CONVEYOR: LibraryCatalogEntry = {
  id: 'cat:plan753-rollconveyor-2m',
  name: 'RollConveyor 2m',
  category: 'conveyor',
  glbUrl: STABLE_URL,
  thumbnailUrl: TINY_PNG,
  footprintMm: [2000, 600],
};

async function bootPlanner(): Promise<PlannerHarness> {
  const harness = setupPlanner();
  harness.plugin.store.addCatalogDirect(CATALOG_URL, {
    version: '1.0',
    name: 'plan753-remove-save',
    entries: [ROLL_CONVEYOR],
  });
  await internals(harness.plugin)._catalogsLoaded;
  await flush();
  return harness;
}

/** Three placements the way `web_layout_place` makes them (`placeComponent`). */
async function placeThree(harness: PlannerHarness): Promise<string[]> {
  const ids: string[] = [];
  for (const x of [0, 2.2, 4.4]) {
    ids.push(await harness.plugin.placeComponent(ROLL_CONVEYOR, [x, 0, 0]));
  }
  await flush();
  return ids;
}

interface GltfNode { name?: string; extras?: { realvirtual?: Record<string, unknown> } }

/**
 * The document save, as `SceneStore._writeBodyInner` performs it: the op log is
 * materialised and baked into the base bytes. The base is an empty document —
 * the `sandbox.glb` of the live session before its first placement.
 */
async function saveLikeDocumentSave(harness: PlannerHarness): Promise<GltfNode[]> {
  const sandbox = new Group();
  sandbox.name = 'sandbox';
  const base = await objectToGlb(sandbox);
  const edits = materialise(h.ops as RvOp[]);
  const result = await bakeIntoGlb(
    base,
    edits,
    makeRegistryBakeResolver(harness.viewer.registry, []),
    { clearCameraWhenUnset: true },
  );
  const json = parseGlbChunks(result.glb).json as { nodes?: GltfNode[] };
  return json.nodes ?? [];
}

function assetReferenceNodeIds(nodes: GltfNode[]): string[] {
  return nodes
    .filter((n) => n.extras?.realvirtual?.[RV_ASSET_REFERENCE_KEY] !== undefined)
    .map((n) => String(n.extras?.realvirtual?.[RV_NODE_ID_KEY]));
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('plan-753 — remove a placement, save the document', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h.ops.length = 0;
    localStorage.removeItem(AUTOSAVE_KEY);
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(new Blob([new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]) /* a bare `glTF` header — the blob cache refuses anything else */]), {
        status: 200,
        headers: { 'Content-Type': 'model/gltf-binary' },
      }),
    ) as ReturnType<typeof vi.spyOn>;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    warnSpy.mockRestore();
    localStorage.removeItem(AUTOSAVE_KEY);
  });

  it('places three: three addPlacement ops, three AssetReference nodes in the file', async () => {
    const harness = await bootPlanner();
    const ids = await placeThree(harness);

    expect(harness.store.getSnapshot().placed.map((p) => p.id)).toEqual(ids);
    expect(h.ops.filter((op) => (op as RvOp).kind === 'addPlacement')).toHaveLength(3);

    const refs = assetReferenceNodeIds(await saveLikeDocumentSave(harness));
    expect(refs.sort()).toEqual([...ids].sort());
  });

  it('UI path (removeByPaths → removePlacement op): the removed placement is NOT in the saved file', async () => {
    const harness = await bootPlanner();
    const ids = await placeThree(harness);
    const removed = ids[2];

    const root = harness.plugin.getPlacedRootById(removed);
    expect(root).not.toBeNull();
    const path = harness.viewer.registry.getPathForNode(root!);
    expect(path).toBeTruthy();

    await harness.plugin.removeByPaths([path!]);
    await flush();

    // Scene + layout store agree with the live observation (list → 2).
    expect(harness.plugin.getPlacedRootById(removed)).toBeNull();
    expect(harness.store.getSnapshot().placed).toHaveLength(2);
    // …and the op log cancels the addPlacement.
    expect(h.ops.filter((op) => (op as RvOp).kind === 'removePlacement')).toHaveLength(1);

    const refs = assetReferenceNodeIds(await saveLikeDocumentSave(harness));
    expect(refs).toHaveLength(2);
    expect(refs).not.toContain(removed);
  });

  /**
   * Characterisation of the CURRENT behaviour — the live finding, reproduced
   * (three refs, the removed id among them, no `removePlacement` op). This
   * plain `it` exists so the `it.fails` below cannot pass for the wrong
   * reason (a harness error is also "a failure"): it goes red the moment the
   * gap is closed, which is when both cases flip together.
   */
  it('MCP path today: removePlacementById records no op, so the save still holds the removed placement (BEHAVIOUR PIN)', async () => {
    const harness = await bootPlanner();
    const ids = await placeThree(harness);
    const removed = ids[2];

    harness.plugin.removePlacementById(removed);
    await flush();

    expect(harness.plugin.getPlacedRootById(removed)).toBeNull();
    expect(harness.store.getSnapshot().placed).toHaveLength(2);
    expect(h.ops.filter((op) => (op as RvOp).kind === 'removePlacement')).toHaveLength(0);

    const refs = assetReferenceNodeIds(await saveLikeDocumentSave(harness));
    expect(refs).toHaveLength(3);
    expect(refs).toContain(removed);
  });

  /**
   * The fix (2026-09-17). `web_layout_remove` now goes through
   * `planner.removeByIds` — the id-keyed twin of `removeByPaths` — which
   * records the `removePlacement` op. `removePlacementById` stays the bare op
   * EXECUTOR (the BEHAVIOUR PIN above still describes it, correctly).
   */
  it('MCP path (web_layout_remove → removeByIds): the removed placement is NOT in the saved file', async () => {
    const harness = await bootPlanner();
    const ids = await placeThree(harness);
    const removed = ids[2];

    expect(await harness.plugin.removeByIds([removed, 'no-such-id'])).toEqual([removed]);
    await flush();

    expect(harness.plugin.getPlacedRootById(removed)).toBeNull();
    expect(harness.store.getSnapshot().placed).toHaveLength(2);
    expect(h.ops.filter((op) => (op as RvOp).kind === 'removePlacement')).toHaveLength(1);

    const refs = assetReferenceNodeIds(await saveLikeDocumentSave(harness));
    expect(refs).toHaveLength(2);
    expect(refs).not.toContain(removed);
  });

  /**
   * Same gap, same fix, for `web_layout_move`: `applyTransformById` is the op
   * executor and recorded nothing, so a pallet lifted onto a conveyor was back
   * on the ground after a reload. `moveById` records the `transformPlacement` op.
   */
  it('MCP path (web_layout_move → moveById): the move is recorded as a transformPlacement op', async () => {
    const harness = await bootPlanner();
    const ids = await placeThree(harness);

    expect(await harness.plugin.moveById(ids[1], [2.2, 0.5, 1], [0, 90, 0])).toBe(true);
    expect(await harness.plugin.moveById('no-such-id', [0, 0, 0], [0, 0, 0])).toBe(false);
    await flush();

    const moves = h.ops.filter((op) => (op as RvOp).kind === 'transformPlacement') as Array<{
      placementId: string; position: number[]; rotation: number[]; prev: { position: number[] };
    }>;
    expect(moves).toHaveLength(1);
    expect(moves[0].placementId).toBe(ids[1]);
    expect(moves[0].position).toEqual([2.2, 0.5, 1]);
    expect(moves[0].rotation).toEqual([0, 90, 0]);
    expect(moves[0].prev.position[1]).toBe(0);
  });
});

// ─── plan-2599: edits inside a session placement, removed, saved ─────────
//
// Customer report 6.9.1, design 3. Since plan-2599 every op the scene document
// records carries the id of the placement that owns its target (`placementId`),
// captured by the real `RvDocument` through the stamping hook of the real
// `SceneStore`; `materialise` drops the ops of a finally removed placement by
// that id. The three write paths of K4 run through the real SceneStore +
// RvDocument (no facade, no pre-stamped ops):
//
//  - normal:   `SceneStore.applyOp` (what `layout.setParams` and the Inspector book)
//  - direct:   `store.document.applyPlanned` (what `placement.setEnabled` books)
//  - expanded: a move whose transform-commit participant adds a field write
//
// Real: viewer + loader, layout planner, SceneStore, the commands `layout.remove`
// and `placement.setEnabled`, the bake, save and reopen. Fakes: project storage
// (in memory, with CAS) and the OPFS body store — as in
// session-placement-edit-remove-save.test.ts.

describe('plan-2599 — a placement added this session: edit inside, layout.remove, save', { timeout: 60_000 }, () => {
  const DOC_ID = 'doc_layout_2599';
  const DOC_PATH = 'scenes/Layout.glb';
  const CELL_A = 'plc-cell-a';
  const CELL_B = 'plc-cell-b';
  const NEW_ID = 'plc-cell-new';
  const NEW2_ID = 'plc-cell-new2';
  const MACHINE_ID = 'plc-machine-new';
  const T0: [number, number, number] = [0, 0, 0];
  const S1: [number, number, number] = [1, 1, 1];

  let innerUrl = '';
  let outerUrl = '';
  let docBytes: ArrayBuffer;
  let opSeq = 0;
  let booted: Booted | null = null;
  let store: SceneStore | null = null;
  let project: FakeDocumentProject | null = null;
  let previousStore: SceneStore | null = null;
  let urlBefore = '';
  const offs: Array<() => void> = [];

  function mkOp<T extends Record<string, unknown>>(body: T): RvScenePrimitiveOp {
    return { id: `op_2599_${++opSeq}`, ts: Date.now() + opSeq * 1000, schemaV: 1, ...body } as unknown as RvScenePrimitiveOp;
  }
  function record(id: string, label: string, position: [number, number, number], url = innerUrl, catalogId = 'cat:cell'): PlacedComponent {
    return { id, catalogId, glbUrl: url, label, position, rotation: T0, scale: S1 };
  }
  const setSpeed = (nodePath: string, value: number) =>
    mkOp({ kind: 'setField', nodePath, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev: 200 });

  interface World { viewer: Booted['h']['viewer']; store: SceneStore; planner: LayoutPlannerPlugin; registry: CommandRegistry }

  async function bootWorld(): Promise<World> {
    booted = await bootRealLoaderViewer();
    const viewer = booted.h.viewer;
    const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
    const planner = new LayoutPlannerPlugin();
    viewer.use(planner);
    project = installFakeDocumentProject({
      documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Layout', section: 'scenes' } as never],
      files: { [DOC_PATH]: new Uint8Array(docBytes.slice(0)) },
    });
    store = new SceneStore(viewer);
    previousStore = getSceneStore();
    setSceneStore(store);
    h.real = store;
    await store.openDocument(DOC_ID, { updateUrl: false });
    await viewer.whenSceneReady();
    const registry = new CommandRegistry();
    ensurePlannerCommandsRegistered(registry);
    ensurePlacementCommandsRegistered(registry);
    return { viewer, store, planner, registry };
  }

  const ctxOf = (w: World) => ({ viewer: w.viewer as unknown as RVViewer, origin: 'mcp' as const });

  /** The real `layout.remove` command (MCP door), as the customer's `layout.remove`. */
  async function removeById(w: World, id: string): Promise<void> {
    expect(await w.registry.execute('layout.remove', { id }, ctxOf(w))).toMatchObject({ ok: true, value: { removed: [id] } });
  }

  async function placeSession(w: World, p: PlacedComponent): Promise<Object3D> {
    await w.store.applyOp(mkOp({ kind: 'addPlacement', placement: p }));
    await w.viewer.whenSceneReady();
    const root = findByName(w.viewer.currentModelRoot!, p.label);
    expect(root, `precondition: ${p.label} is placed`).not.toBeNull();
    return root!;
  }

  function slidePathIn(w: World, root: Object3D): string {
    const slide = findByName(root, 'Slide');
    expect(slide, `precondition: ${root.name} content materialised`).not.toBeNull();
    return w.viewer.registry!.getPathForNode(slide!)!;
  }

  const lastOp = (w: World): RvOp => w.store.document.ops[w.store.document.ops.length - 1];
  const ownersOf = (o: RvOp): Array<string | undefined> =>
    (o.kind === 'composite' ? o.ops : [o]).map((c: RvPrimitiveOp) => placementOwnerOf(c));

  function savedBytes(): Uint8Array {
    const bytes = project!.files.get(DOC_PATH);
    if (!bytes) throw new Error('nothing saved');
    return bytes;
  }
  function placementNodeIds(bytes: Uint8Array): string[] {
    return jsonNodes(bytes)
      .map((n) => (n.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.[RV_NODE_ID_KEY])
      .filter((id): id is string => typeof id === 'string' && id.startsWith('plc-'))
      .sort();
  }
  function allOverrides(bytes: Uint8Array): unknown[] {
    return jsonNodes(bytes)
      .map((n) => (n.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.AssetOverrides)
      .filter(Boolean);
  }
  /** The `AssetOverrides` the save wrote on the reference node of placement `id`. */
  function overridesOf(bytes: Uint8Array, id: string): unknown {
    const node = jsonNodes(bytes).find((n) => (n.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual?.[RV_NODE_ID_KEY] === id);
    expect(node, `placement ${id} is in the file`).toBeTruthy();
    return (node!.extras as { realvirtual: Record<string, unknown> }).realvirtual.AssetOverrides;
  }
  /** The live Drive.TargetSpeed of the Slide inside the placement named `label`. */
  function liveSpeed(w: World, label: string): unknown {
    const root = findByName(w.viewer.currentModelRoot!, label);
    expect(root, `${label} is in the scene`).not.toBeNull();
    const slide = findByName(root!, 'Slide');
    expect(slide, `${label} content materialised`).not.toBeNull();
    return (slide!.userData.realvirtual as { Drive?: { TargetSpeed?: unknown } }).Drive?.TargetSpeed;
  }
  async function reopen(w: World): Promise<void> {
    await w.store.openDocument(DOC_ID, { updateUrl: false });
    await w.viewer.whenSceneReady();
  }

  function refusals(): string[] {
    return getProblems().map((p) => p.code)
      .filter((code) => code === 'nested-transform-refused' || code === 'override-orphaned' || code === 'placement-transform-orphaned');
  }

  beforeEach(async () => {
    urlBefore = window.location.href;
    localStorage.clear();
    clearAllScenes();
    clearAllDocumentAliases();
    setDraftScope(null);
    clearSceneMutationListeners();
    setOpenDocumentBase(null);
    resetProjectStore();
    clearAllProblems();
    await __clearDraftStoresForTests();
    h.bodies.clear();
    if (!innerUrl) innerUrl = await innerDataUrl();
    if (!outerUrl) outerUrl = await outerDataUrl(innerUrl);
    const root = new Group();
    root.name = 'Layout';
    root.add(referenceNode('Cell_A', CELL_A, innerUrl, true, [10, 0, 0], 'cat:cell'));
    root.add(referenceNode('Cell_B', CELL_B, innerUrl, true, [20, 0, 0], 'cat:cell'));
    docBytes = await objectToGlb(root);
  });

  afterEach(() => {
    for (const off of offs.splice(0)) off();
    h.real = null;
    store?.dispose();
    store = null;
    if (previousStore) setSceneStore(previousStore);
    previousStore = null;
    project?.restore();
    project = null;
    booted?.h.dispose();
    booted = null;
    resetProjectStore();
    clearAllScenes();
    clearAllDocumentAliases();
    setOpenDocumentBase(null);
    clearSceneMutationListeners();
    window.history.replaceState(window.history.state, '', urlBefore);
  });

  describe('normal write path (SceneStore.applyOp)', () => {
    it('place -> edit inside -> layout.remove -> save -> save again -> reopen: clean, the placement is gone', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      await w.store.applyOp(setSpeed(slidePathIn(w, root), 500));
      expect(ownersOf(lastOp(w)), 'the real SceneStore stamped the edit with the placement id').toEqual([NEW_ID]);
      await removeById(w, NEW_ID);

      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
      // Saving again from the same log stays clean.
      await w.store.applyOp(mkOp({ kind: 'transformPlacement', placementId: CELL_B, position: [21, 0, 0], rotation: T0, scale: S1,
        prev: { position: [20, 0, 0], rotation: T0, scale: S1 } }));
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      // Reopen the saved file.
      await w.store.openDocument(DOC_ID, { updateUrl: false });
      await w.viewer.whenSceneReady();
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N')).toBeNull();
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_B')!.position.x).toBeCloseTo(21);
      expect(refusals()).toEqual([]);
    });

    it('undo of the remove: the edit is back in the save; redo: gone again; the stamp survives both', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      await w.store.applyOp(setSpeed(slidePathIn(w, root), 500));
      const edit = lastOp(w);
      await removeById(w, NEW_ID);

      await w.store.undo();
      await w.viewer.whenSceneReady();
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N'), 'undo restored the placement').not.toBeNull();
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B, NEW_ID].sort());
      // The concrete target: the Slide (by its address) of the restored placement, Drive.TargetSpeed = 500 — and nothing else.
      expect(overridesOf(savedBytes(), NEW_ID)).toEqual({ byAddress: { [`#${SLIDE_NODE_ID}`]: { Drive: { TargetSpeed: 500 } } } });
      expect(allOverrides(savedBytes())).toHaveLength(1);

      await w.store.redo();
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N'), 'redo removed it again').toBeNull();
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
      expect(w.store.document.ops).toContain(edit);
      expect(placementOwnerOf(edit as RvPrimitiveOp)).toBe(NEW_ID);
      // Reopen the file the redo saved: no Cell_N, the others untouched.
      await reopen(w);
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N')).toBeNull();
      expect(liveSpeed(w, 'Cell_A')).toBe(200);
      expect(refusals()).toEqual([]);
    });

    it('undo of the remove, save, reopen: the placement is back with TargetSpeed 500 on its Slide', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      await w.store.applyOp(setSpeed(slidePathIn(w, root), 500));
      await removeById(w, NEW_ID);
      await w.store.undo();
      await w.viewer.whenSceneReady();
      expect(await w.store.save()).toBe('saved');
      expect(overridesOf(savedBytes(), NEW_ID)).toEqual({ byAddress: { [`#${SLIDE_NODE_ID}`]: { Drive: { TargetSpeed: 500 } } } });

      await reopen(w);
      expect(liveSpeed(w, 'Cell_N'), 'the reopened file holds the edit on the restored placement').toBe(500);
      expect(liveSpeed(w, 'Cell_A')).toBe(200);
      expect(refusals()).toEqual([]);
    });

    it('rename then remove: the remove records the NEW path, the edit only its OLD one — the stamp alone takes it out; save, reopen clean', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      const oldSlide = slidePathIn(w, root);
      await w.store.applyOp(setSpeed(oldSlide, 510));
      // Rename the placement root in the live tree (paths move, the identity stays).
      root.name = 'Cell_R';
      w.viewer.registry!.recomputePathsForSubtrees([root]);
      expect(slidePathIn(w, root), 'precondition: the path changed').not.toBe(oldSlide);
      await removeById(w, NEW_ID);
      const removal = lastOp(w);
      const removeOp = (removal.kind === 'composite' ? removal.ops : [removal as RvPrimitiveOp])
        .find((c: RvPrimitiveOp) => c.kind === 'removePlacement') as { nodePath?: string } | undefined;
      expect(removeOp, 'layout.remove recorded a removePlacement').toBeTruthy();
      expect(oldSlide.startsWith(`${removeOp!.nodePath ?? '\u0000'}/`), 'the recorded removal path does not cover the edit').toBe(false);

      expect(Object.keys(materialise(w.store.document.ops).overlay.nodes)).toEqual([]);
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
      await reopen(w);
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_R')).toBeNull();
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N')).toBeNull();
      expect(refusals()).toEqual([]);
    });

    it('multi-remove: two session placements, each edited, removed in ONE layout.remove -> one step, clean save', async () => {
      const w = await bootWorld();
      const r1 = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      const r2 = await placeSession(w, record(NEW2_ID, 'Cell_M', [40, 0, 0]));
      await w.store.applyOp(setSpeed(slidePathIn(w, r1), 501));
      await w.store.applyOp(setSpeed(slidePathIn(w, r2), 502));
      expect(ownersOf(lastOp(w))).toEqual([NEW2_ID]);
      const paths = [w.viewer.registry!.getPathForNode(r1)!, w.viewer.registry!.getPathForNode(r2)!];
      const before = w.store.document.opCount;
      expect(await w.registry.execute('layout.remove', { id: null, paths }, ctxOf(w))).toMatchObject({ ok: true });
      expect(w.store.document.opCount, 'one history step').toBe(before + 1);
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
    });

    it('a placement the file already held (D23): stamped with its id, removed by NodeId, clean save', async () => {
      const w = await bootWorld();
      const cellA = findByName(w.viewer.currentModelRoot!, 'Cell_A')!;
      await w.store.applyOp(setSpeed(slidePathIn(w, cellA), 500));
      expect(ownersOf(lastOp(w))).toEqual([CELL_A]);
      await removeById(w, CELL_A);
      expect(materialise(w.store.document.ops).removedPlacementIds).toEqual([CELL_A]);
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
    });

    it('K5 + K6: edit and removal in ONE transaction -> the committed entry stamps the edit with the removed placement', async () => {
      const w = await bootWorld();
      const p = record(NEW_ID, 'Cell_N', [30, 0, 0]);
      const root = await placeSession(w, p);
      const slide = slidePathIn(w, root);
      await w.store.withTransaction('Edit and delete', async () => {
        await w.store.applyOp(setSpeed(slide, 777));
        await w.store.applyOp(mkOp({ kind: 'removePlacement', placementId: NEW_ID, placement: p }));
      });
      expect(ownersOf(lastOp(w))).toEqual([NEW_ID, undefined]);
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
    });

    it('K5: ONE composite op (edit inside + removal) through applyOp is stamped before it executes', async () => {
      const w = await bootWorld();
      const p = record(NEW_ID, 'Cell_N', [30, 0, 0]);
      const root = await placeSession(w, p);
      await w.store.applyOp(makeSceneComposite('Edit and delete', [
        setSpeed(slidePathIn(w, root), 778),
        mkOp({ kind: 'removePlacement', placementId: NEW_ID, placement: p }),
      ]));
      expect(ownersOf(lastOp(w))).toEqual([NEW_ID, undefined]);
      expect(await w.store.save()).toBe('saved');
      expect(allOverrides(savedBytes())).toEqual([]);
    });

    it('review #1: ONE composite [remove A, place B under A\'s name, edit inside] -> the edit is B\'s; save keeps it on B, reopen', async () => {
      const w = await bootWorld();
      const a = record(NEW_ID, 'Cell_N', [30, 0, 0]);
      const root = await placeSession(w, a);
      const slide = slidePathIn(w, root);
      const rootPath = w.viewer.registry!.getPathForNode(root)!;
      await w.store.applyOp(makeSceneComposite('Replace and edit', [
        mkOp({ kind: 'removePlacement', placementId: NEW_ID, placement: a, nodePath: rootPath }),
        mkOp({ kind: 'addPlacement', placement: record(NEW2_ID, 'Cell_N', [30, 0, 0]) }),
        setSpeed(slide, 900),
      ]));
      await w.viewer.whenSceneReady();
      expect(ownersOf(lastOp(w)), 'the edit belongs to the placement that holds its path when it runs').toEqual([undefined, undefined, NEW2_ID]);
      const m = materialise(w.store.document.ops);
      expect(m.placements.map((p) => p.id)).toEqual([NEW2_ID]);
      expect(m.overlay.nodes[slide]).toEqual({ Drive: { TargetSpeed: 900 } });

      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B, NEW2_ID].sort());
      expect(overridesOf(savedBytes(), NEW2_ID)).toEqual({ byAddress: { [`#${SLIDE_NODE_ID}`]: { Drive: { TargetSpeed: 900 } } } });
      await reopen(w);
      expect(liveSpeed(w, 'Cell_N')).toBe(900);
      expect(refusals()).toEqual([]);
    });

    it('re-check #1: ONE composite [remove A, place B, edit a B-only node, remove B], then A re-added -> bake and save do not throw, no B-only path', async () => {
      const w = await bootWorld();
      const a = record(NEW_ID, 'Cell_N', [30, 0, 0]);
      const root = await placeSession(w, a);
      const rootPath = w.viewer.registry!.getPathForNode(root)!;
      const bOnly = `${rootPath}/BOnly`;
      expect(w.viewer.registry!.getNodeExact(bOnly), 'precondition: A has no such node').toBeNull();
      const b = record(NEW2_ID, 'Cell_N', [30, 0, 0]);
      await w.store.applyOp(makeSceneComposite('Replace, edit, remove', [
        mkOp({ kind: 'removePlacement', placementId: NEW_ID, placement: a, nodePath: rootPath }),
        mkOp({ kind: 'addPlacement', placement: b }),
        setSpeed(bOnly, 900),
        mkOp({ kind: 'removePlacement', placementId: NEW2_ID, placement: b, nodePath: rootPath }),
      ]));
      await w.viewer.whenSceneReady();
      expect(ownersOf(lastOp(w)), 'the edit is owned by B, which held the path while it ran').toEqual([undefined, undefined, NEW2_ID, undefined]);
      // The original A comes back under the same path.
      await placeSession(w, a);
      const m = materialise(w.store.document.ops);
      expect(m.placements.map((p) => p.id)).toEqual([NEW_ID]);
      expect(Object.keys(m.overlay.nodes)).not.toContain(bOnly);
      // The production bake over the real registry: no NodeNotFoundError.
      await expect(bakeIntoGlb(docBytes.slice(0), m, makeRegistryBakeResolver(w.viewer.registry!, []))).resolves.toBeTruthy();
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B, NEW_ID].sort());
      expect(allOverrides(savedBytes())).toEqual([]);
      await reopen(w);
      expect(findByName(w.viewer.currentModelRoot!, 'Cell_N'), 'A is back after reopen').not.toBeNull();
      expect(refusals()).toEqual([]);
    });
  });

  describe('direct write path (document.applyPlanned)', () => {
    it('an edit planned in the queue slot is stamped by the document; remove -> save clean', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      const slide = slidePathIn(w, root);
      expect(await w.store.document.applyPlanned(() => ({ op: setSpeed(slide, 600), result: 'planned' }))).toBe('planned');
      expect(ownersOf(lastOp(w))).toEqual([NEW_ID]);
      await removeById(w, NEW_ID);
      expect(await w.store.save()).toBe('saved');
      expect(allOverrides(savedBytes())).toEqual([]);
    });

    it('nested placement: placement.setEnabled on the inner reference of a session placement, outer removed -> save clean; undo/redo', async () => {
      const w = await bootWorld();
      const machine = await placeSession(w, record(MACHINE_ID, 'Machine_N', [50, 0, 0], outerUrl, 'cat:machine'));
      const cell = findByName(machine, 'Cell_1');
      expect(cell, 'precondition: nested reference materialised').not.toBeNull();
      const address = w.viewer.registry!.getAddressForNode(cell!)!;
      expect(address).toContain(CELL_REF_NODE_ID);
      const switched = await w.registry.execute('placement.setEnabled', { address, enabled: false }, ctxOf(w));
      expect(switched, JSON.stringify(switched)).toMatchObject({ ok: true });
      expect(lastOp(w)).toMatchObject({ kind: 'setField', placementEnabledAddress: address });
      expect(ownersOf(lastOp(w)), 'the switch is owned by the outer planner record').toEqual([MACHINE_ID]);
      // The switch as booked: AssetReference.enabled = false on the nested reference; the save
      // writes it onto the outer record under the nested reference's address.
      expect(lastOp(w)).toMatchObject({ kind: 'setField', componentType: 'AssetReference', fieldName: 'enabled', value: false });
      const expected = { byAddress: { [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: false } } } };

      await removeById(w, MACHINE_ID);
      expect(Object.keys(materialise(w.store.document.ops).overlay.nodes), 'the switch left with its owner').toEqual([]);

      // Undo, save, redo, save — the order of the normal-path test above.
      await w.store.undo();
      await w.viewer.whenSceneReady();
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B, MACHINE_ID].sort());
      expect(overridesOf(savedBytes(), MACHINE_ID), 'the saved switch: that address, that field, that value').toEqual(expected);
      expect(allOverrides(savedBytes())).toHaveLength(1);

      await w.store.redo();
      expect(await w.store.save()).toBe('saved');
      expect(placementNodeIds(savedBytes())).toEqual([CELL_A, CELL_B]);
      expect(allOverrides(savedBytes())).toEqual([]);
      await reopen(w);
      expect(findByName(w.viewer.currentModelRoot!, 'Machine_N')).toBeNull();
      expect(refusals()).toEqual([]);
    });

    it('nested placement: switch, remove, undo, save, reopen -> the reopened record carries the switch', async () => {
      const w = await bootWorld();
      const machine = await placeSession(w, record(MACHINE_ID, 'Machine_N', [50, 0, 0], outerUrl, 'cat:machine'));
      const address = w.viewer.registry!.getAddressForNode(findByName(machine, 'Cell_1')!)!;
      expect(await w.registry.execute('placement.setEnabled', { address, enabled: false }, ctxOf(w))).toMatchObject({ ok: true });
      expect(lastOp(w)).toMatchObject({ kind: 'setField', componentType: 'AssetReference', fieldName: 'enabled', value: false });
      const booked = { [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: false } } };
      await removeById(w, MACHINE_ID);
      await w.store.undo();
      await w.viewer.whenSceneReady();
      expect(await w.store.save()).toBe('saved');
      expect(overridesOf(savedBytes(), MACHINE_ID)).toEqual({ byAddress: booked });

      await reopen(w);
      const reopened = findByName(w.viewer.currentModelRoot!, 'Machine_N');
      expect(reopened, 'the restored record is in the reopened file').not.toBeNull();
      expect(getAssetOverrides(reopened!)?.byAddress).toEqual(booked);
      expect(refusals()).toEqual([]);
    });
  });

  describe('expanded write path (transform-commit participant)', () => {
    it('a move inside the placement plus the participant\'s field write: both children stamped; remove -> save without a refusal', async () => {
      const w = await bootWorld();
      const root = await placeSession(w, record(NEW_ID, 'Cell_N', [30, 0, 0]));
      const slide = findByName(root, 'Slide')!;
      const slidePath = w.viewer.registry!.getPathForNode(slide)!;
      // A participating component on the moved node (runtime only): the production expansion asks it.
      const extras = slide.userData.realvirtual as Record<string, unknown>;
      extras.Probe2599 = {};
      offs.push(() => { delete extras.Probe2599; });
      offs.push(registerTransformCommitParticipant('Probe2599', {
        expand: (ctx) => [{ id: `op_2599_probe_${++opSeq}`, ts: Date.now(), schemaV: 1, kind: 'setField',
          nodePath: ctx.path, componentType: 'Drive', fieldName: 'TargetSpeed', value: 900, prev: 200 } as RvPrimitiveOp],
      }));
      await w.store.applyOp(mkOp({ kind: 'transformNode', nodePath: slidePath,
        transform: { position: [2.5, 0.5, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [2, 0.5, 0], quaternion: [0, 0, 0, 1] } }));
      const entry = lastOp(w);
      expect(entry).toMatchObject({ kind: 'composite', ops: [{ kind: 'transformNode' }, { kind: 'setField', value: 900 }] });
      expect(ownersOf(entry)).toEqual([NEW_ID, NEW_ID]);

      await removeById(w, NEW_ID);
      const m = materialise(w.store.document.ops);
      expect(m.nodeTransforms).toEqual([]);
      expect(Object.keys(m.overlay.nodes)).toEqual([]);
      expect(await w.store.save()).toBe('saved');
      expect(allOverrides(savedBytes())).toEqual([]);
      expect(refusals()).toEqual([]);
    });
  });
});
