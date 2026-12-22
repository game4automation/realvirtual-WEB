// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SceneStore tests — workspace lifecycle, draft persistence, dirty tracking.
 *
 * Uses a minimal fake RVViewer that records the scenes passed to loadScene.
 * The full plugin infrastructure (planner / overlay editor / camera) is
 * exercised separately by their own tests; here we focus on:
 *   - openScene / openBuiltin / newEmpty / forkFromBase
 *   - save / saveAs / discard / rename / duplicate / delete
 *   - per-base draft autosave-and-restore
 *   - dirty flag behaviour via markDirty (subscription wiring is integration-tested)
 *
 * ## plan-716 Phase 3 — partially ported (§9.0)
 *
 * The plan's disposition for this file is "portieren → open-save-document.test.ts-
 * Familie", and that is what happened: every case that asserted on the DELETED
 * row save (a `scn_` mint, a catalogue row, a body slot) moved to
 * `open-save-document.test.ts`, where it is restated against the document file.
 * What stays here is the mechanics that survive the phase untouched — the
 * workspace lifecycle, the fork, the draft slots, rename, and the catalogue
 * fallbacks that live until Phase 6 deletes the catalogue itself.
 *
 * The cases that DO still call a save verb install a writable project, because
 * since Phase 3 a save writes a document file and needs somewhere to put it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nodeRegistryDouble } from './fixtures/node-registry-double';

// Phase 3: a save BAKES and writes the result as a document file. The bytes are
// irrelevant to every case in this file, and baking for real would need a live
// Three.js scene — which is exactly what the fake viewer exists to avoid.
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: vi.fn(async () => ({
    glb: new Uint8Array([0x67, 0x6c, 0x54, 0x46, 1, 2, 3, 4]),
    warnings: [],
    writtenReferences: [],
  })),
  makeRegistryBakeResolver: () => ({}),
  bakeRequiresFullPath: () => false,
}));
import { deadDraftKey, deadSlotExists, seedDeadDraft } from './helpers/dead-draft-slots';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import {
  type RvScene,
  type SceneBase,
  makeDraftScene,
} from '../src/core/hmi/scene/rv-scene-types';
import {
  readScene,
  writeScene,
  listMetas,
  readActiveId,
} from '../src/core/hmi/scene/rv-scene-storage';
import { documentsOf } from '../src/core/project/rv-project-documents';
import { resetProjectStore } from '../src/core/project/project-store';
import {
  installFakeDocumentProject,
  type FakeDocumentProject,
} from './helpers/fake-document-project';
import { legacySceneId } from './helpers/legacy-scene-id';
import { Object3D } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import type { RvOp, RvRemoveComponentOp } from '../src/core/ops/rv-unified-ops';
import { materialise, sceneComponentRemovalRefusal } from '../src/core/hmi/scene/rv-scene-edits';
import { placementCommandFixture, type PlacementCommandFixture } from './helpers/placement-command-fixture';
import { toArrayBuffer } from './helpers/nested-placement-fixture';

// ─── Fake viewer ────────────────────────────────────────────────────────

interface FakeViewer {
  loadScene: (s: RvScene) => Promise<void>;
  loadEmptyScene: () => Promise<void>;
  getPlugin: <T>(id: string) => T | undefined;
  availableModels: { url: string; label: string }[];
  currentScene: RvScene | null;
  currentModelUrl: string | null;
  /**
   * `openDocument` records the active mode with the session pointer, so a fake
   * viewer that has no `modes` makes every document open throw on the way out.
   * Present since plan-716 Phase 6 — before it, this file reached that verb only
   * on the paths that already failed here.
   */
  modes: { has: (id: string) => boolean; setMode: (id: string) => void; activeMode: string | null };
  loadScenes: RvScene[];
  registry: unknown;
  currentModelRoot: unknown;
  lastLoadResult: unknown;
}

function makeViewer(): FakeViewer {
  const v: FakeViewer = {
    // The bake needs a registry to resolve names against; mocked bake, real
    // guard (`_bakeCurrent` returns null without one).
    registry: nodeRegistryDouble(),
    currentModelRoot: null,
    lastLoadResult: null,
    loadScenes: [],
    availableModels: [
      { url: '/models/Demo.glb', label: 'Demo' },
      { url: '/models/Tests.glb', label: 'Tests' },
    ],
    currentScene: null,
    currentModelUrl: null,
    modes: { has: () => false, setMode: () => {}, activeMode: null },
    loadScene: vi.fn(async (s: RvScene) => {
      v.loadScenes.push(s);
      v.currentScene = s;
      v.currentModelUrl = s.base.kind === 'builtin' ? s.base.url : 'empty:';
    }),
    loadEmptyScene: vi.fn(async () => {
      v.currentScene = null;
      v.currentModelUrl = null;
    }),
    getPlugin: () => undefined,
  };
  return v;
}

const builtinDemo: SceneBase = { kind: 'builtin', url: '/models/Demo.glb', label: 'Demo' };
const empty: SceneBase = { kind: 'empty' };

/**
 * The fixture models `/models/Demo.glb` / `/models/Tests.glb` do not exist on
 * the test server. Until plan-508 Vite answered them with its SPA `index.html`
 * (status 200), and a save embedded that page as the "base bytes". The dev
 * server now answers a missing asset with 404, so the fixture serves a minimal
 * real GLB (empty scene) under those two urls and passes everything else on.
 */
function minimalGlb(): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }] }));
  const jsonLength = (json.length + 3) & ~3;
  const buf = new ArrayBuffer(20 + jsonLength);
  const view = new DataView(buf);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, buf.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  const bytes = new Uint8Array(buf);
  bytes.fill(0x20, 20);
  bytes.set(json, 20);
  return buf;
}
function serveFixtureModels(): { mockRestore(): void } {
  const realFetch = globalThis.fetch.bind(globalThis);
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/\/models\/(Demo|Tests)\.glb$/.test(new URL(url, location.href).pathname)) {
      return new Response(minimalGlb(), { status: 200, headers: { 'content-type': 'model/gltf-binary' } });
    }
    return realFetch(input as RequestInfo, init);
  });
}

describe('SceneStore', () => {
  let viewer: FakeViewer;
  let store: SceneStore;
  /** Installed per test — see the file header for why it is not global. */
  let project: FakeDocumentProject | null = null;
  let fixtureModels: { mockRestore(): void } | null = null;

  beforeEach(() => {
    fixtureModels = serveFixtureModels();
    localStorage.clear();
    resetProjectStore();
    project = null;
    viewer = makeViewer();
    // Cast the fake viewer; SceneStore only uses the methods/fields above.
    store = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
  });

  afterEach(() => {
    fixtureModels?.mockRestore();
    fixtureModels = null;
    project?.restore();
    resetProjectStore();
  });

  describe('JSON-only export preflight', () => {
    it('reads the base JSON without baking or exporting a document', async () => {
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      const exportGlb = vi.spyOn(store, 'exportSceneGlb').mockRejectedValue(new Error('Preflight must not export.'));
      const { bakeIntoGlb } = await import('../src/core/hmi/scene/rv-scene-glb-bake');
      vi.mocked(bakeIntoGlb).mockClear();
      try {
        expect(await store.documentExportJson()).toMatchObject({ scene: 0, scenes: [{ nodes: [] }] });
        expect(exportGlb).not.toHaveBeenCalled();
        expect(bakeIntoGlb).not.toHaveBeenCalled();
      } finally {
        exportGlb.mockRestore();
      }
    });

    it('refuses a stale base count after edits without falling back to an export', async () => {
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      await store.applyOp({
        id: 'preflight-edit', ts: Date.now(), schemaV: 1, kind: 'setField',
        nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed', value: 200, prev: 100,
      });
      const exportGlb = vi.spyOn(store, 'exportSceneGlb').mockRejectedValue(new Error('Preflight must not export.'));
      try {
        await expect(store.documentExportJson()).rejects.toThrow('Placement count is unavailable');
        expect(exportGlb).not.toHaveBeenCalled();
      } finally {
        exportGlb.mockRestore();
      }
    });
  });

  // ─── Catalogue ────────────────────────────────────────────────────────

  describe('catalogue', () => {
    it('mirrors viewer.availableModels into builtins', () => {
      const snap = store.getSnapshot();
      expect(snap.builtins).toHaveLength(2);
      expect(snap.builtins[0].label).toBe('Demo');
    });

    it('has no scene catalogue at all — the accessor is gone (plan-716 Phase 6)', () => {
      expect('listScenes' in store).toBe(false);
      expect('listBuiltins' in store).toBe(false);
    });
  });

  // ─── Workspace ────────────────────────────────────────────────────────

  describe('openBuiltin', () => {
    it('produces a fresh draft when no per-base draft exists', async () => {
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      const snap = store.getSnapshot();
      expect(snap.draft?.base).toEqual(builtinDemo);
      expect(snap.saved).toBeNull();
      expect(snap.isDraft).toBe(true);
      expect(snap.dirty).toBe(false);                // fresh open is clean
      expect(viewer.loadScenes).toHaveLength(1);
      expect(viewer.loadScenes[0].edits.ops).toEqual([]);
    });

    it('ignores a leftover op-log draft slot (plan-413 phase 6)', async () => {
      // A previous release could autosave an op log here. That reader is gone:
      // an autosave is a GLB body, and resuming a JSON op log would mean two
      // formats claiming the same workspace. The slot is simply not consulted.
      seedDeadDraft(builtinDemo);

      await store.openBuiltin('/models/Demo.glb', 'Demo');
      const snap = store.getSnapshot();
      expect(snap.draft?.edits.ops).toEqual([]);
      expect(snap.dirty).toBe(false);
      expect(viewer.loadScenes[0].edits.ops).toEqual([]);
    });
  });

  describe('newEmpty', () => {
    it('produces an empty-base draft', async () => {
      await store.newEmpty();
      const snap = store.getSnapshot();
      expect(snap.draft?.base.kind).toBe('empty');
      expect(snap.isDraft).toBe(true);
    });
  });

  // ─── Save / Save As ───────────────────────────────────────────────────

  describe('save / saveAs', () => {
    // PORTED (plan-716 Phase 3, §9.0). The two cases that pinned the row save —
    // "promotes a draft into a saved scene with a fresh `scn_` id" and "updates
    // in place, catalogue row carries the op log" — now live in
    // `open-save-document.test.ts` against the document file. What is kept here
    // is the surviving statement of each: a save makes the workspace clean and
    // named, and `saveAs` always produces a DIFFERENT document.

    it('save() promotes a draft into a saved document', async () => {
      project = installFakeDocumentProject();
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      await store.applyOp({
        id: 'op_promote', ts: Date.now(), schemaV: 1, kind: 'setField',
        nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed',
        value: 200, prev: 100,
      });

      await store.save();

      const snap = store.getSnapshot();
      expect(snap.saved).not.toBeNull();
      expect(snap.saved!.id).not.toBe('draft');
      expect(snap.dirty).toBe(false);
      // RE-PINNED: a document row, never a catalogue row and never a `scn_`.
      expect(snap.saved!.id.startsWith('scn_')).toBe(false);
      expect(documentsOf(project.project())).toHaveLength(1);
      expect(listMetas()).toEqual([]);
    });

    it('reuses the linked legacy id for navigation without rewriting the cache entry', async () => {
      const seeded = writeScene({ ...makeDraftScene(builtinDemo, 'Legacy'), id: legacySceneId() });
      const before = listMetas();
      await store.openScene(seeded.id);
      expect(store.getSnapshot().saved?.name).toBe('Legacy');
      expect(new URL(window.location.href).searchParams.get('scene')).toBe(seeded.id);
      expect(readActiveId()).toBe(seeded.id);
      expect(listMetas()).toEqual(before);
      expect(readScene(seeded.id)).toEqual(seeded);
    });

    it('saveAs always creates a new id', async () => {
      project = installFakeDocumentProject();
      const seeded = writeScene({
        ...makeDraftScene(builtinDemo, 'A'),
        id: legacySceneId(),
      });
      await store.openScene(seeded.id);
      const newId = await store.saveAs('B');
      expect(newId).not.toBe(seeded.id);
      expect(documentsOf(project.project())).toHaveLength(1);
      expect(store.getSnapshot().saved?.name).toBe('B');
    });
  });

  // ─── Discard / Rename / Duplicate / Delete ─────────────────────────────

  describe('discard', () => {
    it('reloads the saved snapshot when one exists', async () => {
      const seeded = writeScene({
        ...makeDraftScene(builtinDemo, 'A'),
        id: legacySceneId(),
      });
      await store.openScene(seeded.id);
      Object.assign(store.getSnapshot().draft!, { name: 'B (unsaved)' });
      const callsBefore = viewer.loadScenes.length;
      await store.discard();
      // discard reloads the saved scene → another loadScene call.
      expect(viewer.loadScenes.length).toBeGreaterThan(callsBefore);
      expect(store.getSnapshot().saved?.name).toBe('A');
    });

    it('on a fresh draft (no saved), reloads the bare base', async () => {
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      Object.assign(store.getSnapshot().draft!, { name: 'My edits' });
      // Nothing writes this slot any more, but discard still has to sweep what
      // an earlier release left in it — otherwise a stale key outlives the
      // scene it belonged to forever.
      const key = seedDeadDraft(builtinDemo);
      await store.discard();
      expect(deadSlotExists(key)).toBe(false);
    });
  });

  // ── rename / duplicate / createEmpty / delete are DOCUMENT ops ──────────
  //
  // Four describe blocks stood here, each exercising the catalogue fallback of
  // one verb, and each already labelled "kept until Phase 6". The verbs no
  // longer have a catalogue branch to take: `duplicate`, `delete` and
  // `createEmpty` refuse an id that names no document, and `rename` writes the
  // manifest row. Their coverage is the §9.3 family in
  // `open-save-document.test.ts`, against a project they can actually write to.

  describe('the catalogue verbs refuse what is not a document', () => {
    it('duplicate and delete throw on a bare catalogue row', async () => {
      const seeded = writeScene({
        ...makeDraftScene(builtinDemo, 'A'),
        id: legacySceneId(),
      });
      await expect(store.duplicate(seeded.id)).rejects.toThrow(/not found/i);
      await expect(store.delete(seeded.id)).rejects.toThrow(/not found/i);
      // Refused, not half-done: the row and its body are exactly as they were.
      expect(readScene(seeded.id)?.name).toBe('A');
    });

    it('rename is a no-op for an id with no manifest row', async () => {
      const seeded = writeScene({
        ...makeDraftScene(builtinDemo, 'A'),
        id: legacySceneId(),
      });
      await store.rename(seeded.id, 'A Renamed');
      expect(readScene(seeded.id)?.name).toBe('A');
    });

    it('createEmpty says so when there is nowhere to put a document', async () => {
      await expect(store.createEmpty()).rejects.toThrow(/writable project/i);
      expect(listMetas()).toEqual([]);
    });
  });

  // ─── markGlbActive / boot path ────────────────────────────────────────

  describe('markGlbActive', () => {
    it('synthesizes a draft for the given builtin and updates viewer.currentScene', () => {
      store.markGlbActive('/models/Demo.glb', 'Demo');
      const snap = store.getSnapshot();
      expect(snap.draft?.base).toEqual(builtinDemo);
      expect(viewer.currentScene?.base).toEqual(builtinDemo);
    });

    it('is idempotent for the same base', () => {
      store.markGlbActive('/models/Demo.glb', 'Demo');
      const before = store.getSnapshot().draft;
      store.markGlbActive('/models/Demo.glb', 'Demo');
      const after = store.getSnapshot().draft;
      expect(after).toBe(before);
    });
  });

  // ─── Open / save / export flows ───────────────────────────────────────

  describe('open / save / export flows', () => {
    it('openBuiltin loads the GLB base into the draft', async () => {
      await store.openBuiltin('/models/Demo.glb', 'Demo');
      const snap = store.getSnapshot();
      expect(snap.draft?.base).toEqual(builtinDemo);
    });

    it('newEmpty + saveAs creates a named empty document', async () => {
      // RE-PINNED (Phase 3): both halves became document verbs. `newEmpty`
      // MINTS a document, and `saveAs` copies it under the given name — so the
      // project ends with two rows and the second one carries the name.
      project = installFakeDocumentProject();
      await store.newEmpty();
      const id = await store.saveAs('Empty A');

      expect(id).toMatch(/^doc_/);
      const row = documentsOf(project.project()).find(d => d.id === id)!;
      expect(row.name).toBe('Empty A');
      // User decision 2026-08-30 (plan-719 residual): new documents save to the project root
      expect(row.path).toBe('Empty A.glb');
      expect(listMetas()).toEqual([]);
    });

    // `exportSceneJSON` went with the JSON scene reader (plan-413 phase 6):
    // a v3 catalogue row describes a body it does not carry, so the file it
    // produced could not be opened anywhere. `Export .glb…` is the verb now.
  });
});

/** P1 guards are exercised on a real document and live registry. The older
 * lifecycle cases above keep their bake mock; byte assertions here explicitly
 * use the real bake AND resolver, never the mock's constant output. */
describe('plan-2646 §9.2c scene component ownership (browser)', () => {
  let r: PlacementCommandFixture | undefined;
  let bake: typeof import('../src/core/hmi/scene/rv-scene-glb-bake');

  beforeEach(async () => {
    bake = await vi.importActual<typeof import('../src/core/hmi/scene/rv-scene-glb-bake')>('../src/core/hmi/scene/rv-scene-glb-bake');
    r = await placementCommandFixture({ document(root) {
      const own = new Object3D(); own.name = 'GuardOwned'; setNodeId(own, 'guard-owned');
      own.userData.realvirtual = { ...own.userData.realvirtual, SyntheticBase: { Value: 'base' } };
      root.add(own);
    } });
  });
  afterEach(() => { vi.restoreAllMocks(); r?.dispose(); r = undefined; });

  function own() { return r!.node('guard-owned')!; }
  function pathOf(node: Object3D) { return r!.viewer.registry!.getPathForNode(node)!; }
  function inventory() {
    const nodes: unknown[] = [];
    r!.viewer.currentModelRoot!.traverse(node => nodes.push({ uuid: node.uuid, path: pathOf(node),
      components: JSON.stringify(node.userData.realvirtual) }));
    return nodes;
  }
  async function bytes() {
    const path = r!.project.documents()[0].path, registry = r!.viewer.registry!;
    const base = r!.project.files.get(path)!;
    return (await bake.bakeIntoGlb(toArrayBuffer(base), materialise(r!.document.ops),
      bake.makeRegistryBakeResolver(registry, []), { expectedNames: registry.getGltfNodeNames() })).glb;
  }
  function remove(nodePath: string, componentType = 'SyntheticBase'): RvRemoveComponentOp {
    return { ...assetOpHeader(), kind: 'removeComponent', nodePath, componentType,
      prevFields: structuredClone(r!.viewer.registry!.getNode(nodePath)!.userData.realvirtual[componentType]) };
  }
  async function assertAtomicRefusal(op: RvOp, expected: Record<string, unknown>) {
    const history = r!.document.captureHistory(), count = r!.document.opCount;
    const writes = r!.project.writes.length;
    const beforeNodes = inventory(), beforeBytes = await bytes();
    const sourcePath = r!.project.documents()[0].path, source = r!.project.files.get(sourcePath)!.slice();
    const forward = vi.spyOn(r!.document.executor, 'applyForward');
    // Soft checks continue through every invariant on the deliberately red baseline.
    const error = await r!.document.applyOp(op).then(() => undefined, (e: unknown) => e);
    expect.soft(error).toMatchObject(expected);
    expect.soft(forward).not.toHaveBeenCalled();
    expect.soft(r!.document.opCount).toBe(count);
    expect.soft(r!.document.captureHistory()).toEqual(history);
    expect.soft(inventory()).toEqual(beforeNodes);
    expect.soft(await bytes()).toEqual(beforeBytes);
    expect.soft(r!.project.files.get(sourcePath)).toEqual(source);
    expect.soft(r!.project.writes).toHaveLength(writes);
  }

  it.each(['placement-root', 'content', 'composite'] as const)
    ('refuses direct addComponent in %s before the executor, log or bytes change', async target => {
      const node = target === 'placement-root' ? r!.node()! : r!.node('nid-slide', 'p')!;
      expect(node).toBeTruthy(); const nodePath = pathOf(node);
      const add: RvOp = { ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} };
      const op: RvOp = target === 'composite' ? { ...assetOpHeader(), kind: 'composite', label: 'Atomic add', ops: [
        { ...assetOpHeader(), kind: 'setField', nodePath: pathOf(own()), componentType: 'SyntheticBase', fieldName: 'Value', value: 'changed', prev: 'base' },
        add,
      ] } : add;
      await assertAtomicRefusal(op, { name: 'ReferenceGuardError', code: 'structural-in-reference', nodePath });
    });

  it.each(['direct', 'composite'] as const)
    ('refuses %s base-GLB removal with the exact English reason, node path and component type', async mode => {
      const nodePath = pathOf(own()), removal = remove(nodePath);
      const op: RvOp = mode === 'direct' ? removal : { ...assetOpHeader(), kind: 'composite', label: 'Atomic removal', ops: [
        { ...assetOpHeader(), kind: 'setField', nodePath, componentType: 'SyntheticBase', fieldName: 'Value', value: 'changed', prev: 'base' },
        removal,
      ] };
      await assertAtomicRefusal(op, { message: 'A component from the base GLB cannot be removed in a scene.', nodePath, componentType: 'SyntheticBase' });
    });

  it('a same-name log addition cannot reclassify a component already in the base GLB', async () => {
    const nodePath = pathOf(own());
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticBase', fields: { Value: 'replacement' } });
    await assertAtomicRefusal(remove(nodePath), { message: 'A component from the base GLB cannot be removed in a scene.', nodePath, componentType: 'SyntheticBase' });
  });

  it('an earlier addition in the same composite cannot hide base provenance', async () => {
    const nodePath = pathOf(own());
    await assertAtomicRefusal({ ...assetOpHeader(), kind: 'composite', label: 'Replace base component', ops: [
      { ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticBase', fields: {} },
      remove(nodePath),
    ] }, { message: 'A component from the base GLB cannot be removed in a scene.', nodePath, componentType: 'SyntheticBase' });
  });

  async function saveAndEvictBytes(mode: 'save' | 'save-as') {
    // Keep the real save lifecycle and file bytes. Only the older lifecycle
    // cases above use the module's constant bake result.
    const module = await import('../src/core/hmi/scene/rv-scene-glb-bake');
    const writer = vi.mocked(module.bakeIntoGlb), previous = writer.getMockImplementation()!;
    writer.mockImplementation((base, edits, _resolver, opts) => bake.bakeIntoGlb(base, edits,
      bake.makeRegistryBakeResolver(r!.viewer.registry!, []), opts));
    try {
      if (mode === 'save') expect(await r!.scene.save()).toBe('saved');
      else expect(await r!.scene.saveAs('Component provenance copy')).toBeTruthy();
    } finally { writer.mockImplementation(previous); }
    // Exercise the guard with no byte cache, independently of whether a save
    // keeps its bake buffer in this version of SceneStore.
    r!.scene['_baseBytes'] = null;
    expect(r!.scene['_baseBytes']).toBeNull();
  }

  it.each(['save', 'save-as'] as const)('permits removing a log component after %s and byte-cache eviction', async mode => {
    const nodePath = pathOf(own());
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} });
    await saveAndEvictBytes(mode);
    const count = r!.document.opCount;
    await r!.document.applyOp(remove(nodePath, 'SyntheticAdded'));
    expect(r!.document.opCount).toBe(count + 1);
    expect(own().userData.realvirtual.SyntheticAdded).toBeUndefined();
    expect(own().userData.realvirtual.SyntheticBase).toEqual({ Value: 'base' });
  });

  it.each(['save', 'save-as'] as const)('still refuses a base component atomically after %s and byte-cache eviction', async mode => {
    const nodePath = pathOf(own());
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} });
    await saveAndEvictBytes(mode);
    await assertAtomicRefusal(remove(nodePath), { name: 'SceneBaseComponentError',
      message: 'A component from the base GLB cannot be removed in a scene.', nodePath, componentType: 'SyntheticBase' });
  });

  it('permits addComponent then removeComponent on a new node in a newEmpty base', async () => {
    // Without a writable project, New uses the actual kind:empty workspace.
    r!.project.restore();
    resetProjectStore();
    await r!.scene.newEmpty();
    expect(r!.scene.getSnapshot().draft?.base.kind).toBe('empty');
    r!.scene['_baseBytes'] = null;
    const parentPath = pathOf(r!.viewer.currentModelRoot!), nodePath = `${parentPath}/AddedComponentNode`;
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addNode', nodePath, spec: {
      parentPath, name: 'AddedComponentNode', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: {},
    } });
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} });
    const node = r!.viewer.registry!.getNodeExact(nodePath)!;
    expect(node.userData.realvirtual.SyntheticAdded).toEqual({});
    expect(r!.scene['_baseBytes']).toBeNull();
    await r!.document.applyOp(remove(nodePath, 'SyntheticAdded'));
    expect(node.userData.realvirtual.SyntheticAdded).toBeUndefined();
    expect(r!.document.ops.at(-1)?.kind).toBe('removeComponent');
  });

  it('gives an explicit log origin priority when source membership is genuinely unknown', async () => {
    const nodePath = pathOf(own());
    await r!.document.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} });
    r!.scene['_baseBytes'] = null;
    r!.scene['_baseComponentKeys'] = null;
    await expect(r!.document.applyOp(remove(nodePath))).rejects.toThrow(
      'The scene base is unavailable; component removal cannot be verified.');
    await r!.document.applyOp(remove(nodePath, 'SyntheticAdded'));
    expect(own().userData.realvirtual.SyntheticAdded).toBeUndefined();
  });

  it('checks component provenance with exact op paths without calling the name fallback', () => {
    const nodePath = pathOf(own()), removal = remove(nodePath);
    const fallback = vi.spyOn(r!.viewer.registry!, 'getNode').mockImplementation(() => {
      throw new Error('Component provenance must use exact paths.');
    });
    expect(sceneComponentRemovalRefusal(removal, [], r!.scene['_baseComponentKeys'], r!.viewer.registry))
      .toMatchObject({ name: 'SceneBaseComponentError', nodePath, componentType: 'SyntheticBase' });
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each(['separate-ops', 'one-composite'] as const)('permits removing a genuinely log-created component (%s), without requiring the P2 fold', async mode => {
    const nodePath = pathOf(own()), beforeBytes = await bytes();
    const add: RvOp = { ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'SyntheticAdded', fields: {} };
    const removal: RvOp = { ...assetOpHeader(), kind: 'removeComponent', nodePath, componentType: 'SyntheticAdded', prevFields: {} };
    if (mode === 'one-composite') {
      await r!.document.applyOp({ ...assetOpHeader(), kind: 'composite', label: 'Add and remove', ops: [add, removal] });
      expect(r!.document.opCount).toBe(1);
    } else {
      await r!.document.applyOp(add);
      expect(own().userData.realvirtual.SyntheticAdded).toEqual({});
      await r!.document.applyOp(removal); expect(r!.document.opCount).toBe(2);
      await r!.document.undo(); expect(own().userData.realvirtual.SyntheticAdded).toEqual({});
      await r!.document.redo();
    }
    expect(own().userData.realvirtual.SyntheticAdded).toBeUndefined();
    expect(own().userData.realvirtual.SyntheticBase).toEqual({ Value: 'base' });
    expect(await bytes()).toEqual(beforeBytes);
  });
});

describe('plan-2646 §9.4 existing MotionTarget documents', { timeout: 120_000 }, () => {
  let w: import('./helpers/scene-component-save-fixture').ComponentSaveWorld | undefined;
  let urlBefore: string;
  beforeEach(async () => {
    urlBefore = location.href;
    await (await import('./helpers/scene-component-save-fixture')).resetComponentSaveStorage();
  });
  afterEach(async () => {
    w?.dispose(); w = undefined;
    await (await import('./helpers/scene-component-save-fixture')).resetComponentSaveStorage();
    history.replaceState(history.state, '', urlBefore);
  });
  it.each([
    { Group: { type: 'ComponentReference', componentType: 'MotionGroup', address: '#component-group' }, Variable: 'ExistingPoint' },
    { Group: null, Variable: 'ExistingPoint' },
    { Variable: 'ExistingPoint' },
  ])('loads %j unchanged without writes, migration or dirty state (positive control)', async binding => {
    // §9.4 Bestand — GREEN: load-only test; the suite's bake mock must NEVER be called here.
    const { componentSaveWorld, SOURCE_PATH, SOURCE_ID } = await import('./helpers/scene-component-save-fixture');
    const { bakeIntoGlb } = await import('../src/core/hmi/scene/rv-scene-glb-bake');
    vi.mocked(bakeIntoGlb).mockClear();
    w = await componentSaveWorld('save-as', binding);
    expect(w.point().userData.realvirtual.MotionTarget).toEqual(binding);
    expect(w.project.files.get(SOURCE_PATH)).toEqual(w.source);
    expect(w.project.writes).toEqual([]);
    expect(w.store.document.ops).toEqual([]);
    expect(w.store.document.dirty).toBe(false);
    await w.reopen(SOURCE_ID);
    expect(w.point().userData.realvirtual.MotionTarget).toEqual(binding);
    expect(w.project.files.get(SOURCE_PATH)).toEqual(w.source);
    expect(w.project.writes).toEqual([]);
    expect(w.store.document.ops).toEqual([]);
    expect(w.store.document.dirty).toBe(false);
    expect(bakeIntoGlb).not.toHaveBeenCalled();
  });
});
