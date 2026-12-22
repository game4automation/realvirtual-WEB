// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 2 step 1 and 2 — MEASUREMENT of the base switch on a large
 * scene, and of the autosave after it (base stored once, then the delta).
 *
 * NOT a suite test: it is skipped unless the local files are named, it asserts
 * no duration, and it only prints `P21-2492-MEASURE <json>` lines. Customer
 * files are read from the local disk through the Vite dev server and never
 * leave the machine.
 *
 *   VITE_RV_INTEGRATE_MEASURE_LAYOUT  url of a layout document with placements
 *   VITE_RV_INTEGRATE_MEASURE_PART    url of the ONE part every placement is pointed at
 *   VITE_RV_INTEGRATE_MEASURE_RELOAD  url of the largest document (pure reload time)
 *
 * e.g. `/@fs/C:/…/projects/<project>/<layout>.glb`. Run with
 * `npm test -- tests/reference-integrate-large-scene.measure.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The REAL body store (localStorage pointers + OPFS blobs), wrapped so single
// calls can be timed and refused.
const mocks = vi.hoisted(() => ({
  wrapAll: (module: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(module).map(([k, v]) => [k, typeof v === 'function' ? vi.fn(v as (...a: unknown[]) => unknown) : v])),
}));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async (original) => mocks.wrapAll(await original<Record<string, unknown>>()));
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', async (original) => {
  const module = await original<Record<string, unknown>>();
  return { ...module, bakeIntoGlb: vi.fn(module.bakeIntoGlb as (...a: unknown[]) => unknown) };
});

import * as io from '../src/core/hmi/scene/rv-scene-glb-io';
import * as bake from '../src/core/hmi/scene/rv-scene-glb-bake';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import { decodeDraftDelta } from '../src/core/hmi/scene/scene-base-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';

const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env;
const LAYOUT_URL = env.VITE_RV_INTEGRATE_MEASURE_LAYOUT;
const PART_URL = env.VITE_RV_INTEGRATE_MEASURE_PART;
const RELOAD_URL = env.VITE_RV_INTEGRATE_MEASURE_RELOAD;

const DOC_ID = 'doc_integrate_measure';
const DOC_PATH = 'scenes/IntegrateMeasure.glb';

type Rv = Record<string, Record<string, unknown>>;
type JsonNode = { name?: string; extras?: { realvirtual?: Rv } };

let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;

function emit(label: string, value: unknown): void {
  // eslint-disable-next-line no-console
  console.log(`P21-2492-MEASURE ${label} ${JSON.stringify(value)}`);
}

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024 * 10) / 10;
const heapMb = (): number | null => {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? mb(memory.usedJSHeapSize) : null;
};

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - t0), value };
}

function jsonOf(bytes: ArrayBuffer | Uint8Array): { nodes: JsonNode[]; meshes: unknown[] } {
  const json = parseGlbChunks(bytes).json as { nodes?: JsonNode[]; meshes?: unknown[] };
  return { nodes: json.nodes ?? [], meshes: json.meshes ?? [] };
}

function describeBytes(bytes: ArrayBuffer | Uint8Array) {
  const { nodes, meshes } = jsonOf(bytes);
  return {
    mb: mb(bytes.byteLength),
    nodes: nodes.length,
    meshes: meshes.length,
    references: nodes.filter((n) => n.extras?.realvirtual?.AssetReference).length,
    integrated: nodes.filter((n) => n.extras?.realvirtual?.IntegratedReference).length,
  };
}

async function open(fileBytes: Uint8Array) {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
  const planner = new LayoutPlannerPlugin();
  viewer.use(planner);
  project = installFakeDocumentProject({
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'IntegrateMeasure', section: 'scenes' } as never],
    files: { [DOC_PATH]: fileBytes },
  });
  store = new SceneStore(viewer);
  const opened = await timed(async () => {
    await store!.openDocument(DOC_ID, { updateUrl: false });
    await viewer.whenSceneReady();
  });
  return { viewer, store, planner, sw: await store.baseSwitch(), openMs: opened.ms };
}

beforeEach(async () => {
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearAllProblems();
  await __clearDraftStoresForTests();
  await clearAllBlobs();
});

function closeWorld(): void {
  store?.dispose(); store = null;
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
}

/** The layout with every placement pointed at the local part. */
async function measureLayout(): Promise<{ layout: Uint8Array; references: number }> {
  const [layoutRaw, partHead] = await Promise.all([
    fetch(LAYOUT_URL!).then((r) => r.arrayBuffer()),
    fetch(PART_URL!, { method: 'HEAD' }),
  ]);
  const chunks = parseGlbChunks(layoutRaw);
  const nodes = ((chunks.json as { nodes?: JsonNode[] }).nodes ?? []);
  let references = 0;
  for (const node of nodes) {
    const rv = node.extras?.realvirtual;
    const ref = rv?.AssetReference;
    if (!ref) continue;
    rv!.AssetReference = { assetId: 'cat:measure-part', path: PART_URL!, ...(ref.bounds ? { bounds: ref.bounds } : {}) };
    references++;
  }
  emit('input', {
    layout: decodeURIComponent(LAYOUT_URL!.split('/').pop() ?? ''), layoutBytes: layoutRaw.byteLength,
    part: decodeURIComponent(PART_URL!.split('/').pop() ?? ''), partMb: mb(Number(partHead.headers.get('content-length') ?? 0)),
    placements: references, layoutNodes: nodes.length,
  });
  return { layout: rebuildGlbWithJson(chunks), references };
}

afterEach(async () => {
  closeWorld();
  localStorage.clear();
  await clearAllBlobs();
  resetProjectStore();
  clearAllScenes();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
});

describe.skipIf(!LAYOUT_URL || !PART_URL)('MEASURE plan-2492 — base switch on a large scene (LOCAL files)', () => {
  it('integrate one, undo, redo, integrate all: duration and held bytes', async () => {
    const { layout, references } = await measureLayout();

    const w = await open(layout);
    // The placement ids as the planner adopted them (= the reference nodes' ids).
    const ids = w.planner.store.getSnapshot().placed.map((p) => p.id);
    expect(ids.length).toBe(references);
    emit('open', { ms: w.openMs, heapMb: heapMb(), placed: w.viewer.registry!.getRegisteredOccurrences().length - 1 });

    // Split one integration into its parts.
    const parts = { decodeMs: 0, reprojectMs: 0 };
    const placements = w.viewer.placements as unknown as { decodeFreshModel: (...args: unknown[]) => Promise<unknown> };
    const decode = placements.decodeFreshModel.bind(placements);
    placements.decodeFreshModel = async (...args: unknown[]) => {
      const t0 = performance.now();
      try { return await decode(...args); } finally { parts.decodeMs += Math.round(performance.now() - t0); }
    };
    const sw = w.sw as unknown as { reproject: (bytes: ArrayBuffer, ops: readonly unknown[]) => Promise<void> };
    const reproject = sw.reproject.bind(sw);
    sw.reproject = async (bytes, ops) => {
      const t0 = performance.now();
      try { await reproject(bytes, ops); } finally { parts.reprojectMs += Math.round(performance.now() - t0); }
    };
    const step = async (label: string, fn: () => Promise<void>): Promise<void> => {
      parts.decodeMs = 0; parts.reprojectMs = 0;
      const run = await timed(async () => { await fn(); await w.viewer.whenSceneReady(); });
      const stats = w.sw.stats();
      emit(label, {
        ms: run.ms, decodeMs: parts.decodeMs, reloadMs: parts.reprojectMs, bakeMs: Math.max(0, run.ms - parts.decodeMs - parts.reprojectMs),
        held: stats.held, heldMb: mb(stats.bytes), inLog: stats.inLog, inRedo: stats.inRedo, heapMb: heapMb(),
        audit: w.viewer.registry!.auditIdIndex(),
      });
    };
    const priv = w.store as unknown as { _ensureBaseBytes(): Promise<ArrayBuffer | null>; _bakeCurrent(): Promise<Uint8Array | null> };

    await step('integrate-one', () => w.sw.integrate([ids[0]]));
    emit('base-after-one', describeBytes((await priv._ensureBaseBytes())!));
    await step('undo-one', () => w.store.undo());
    await step('redo-one', () => w.store.redo());
    const baked = await timed(() => priv._bakeCurrent());
    emit('bake-current-on-marker', { ms: baked.ms, mb: baked.value ? mb(baked.value.byteLength) : null });
    await step('undo-one-again', () => w.store.undo());

    await step('integrate-all', () => w.sw.integrate(ids, { all: true }));
    emit('base-after-all', describeBytes((await priv._ensureBaseBytes())!));
    await step('undo-all', () => w.store.undo());
    await step('redo-all', () => w.store.redo());
    emit('problems', getProblems().map((p) => p.code).slice(0, 20));
  }, 3_000_000);

  it('autosave after an integration: the base once, then the delta, recovery, a refused store', async () => {
    const { layout } = await measureLayout();
    const slot = `draft/${DOC_ID}`;
    // Time every write and read of the body store.
    const calls: Array<{ fn: string; slot: string; ms: number; mb: number }> = [];
    const realWrite = vi.mocked(io.writeSceneGlbBody).getMockImplementation()!;
    const realRead = vi.mocked(io.readSceneGlbBody).getMockImplementation()!;
    let refuseBases = false;
    vi.mocked(io.writeSceneGlbBody).mockImplementation(async (write) => {
      if (refuseBases && write.sceneId.startsWith('draft/~base/')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      const t0 = performance.now();
      try { return await realWrite(write); } finally {
        calls.push({ fn: 'write', slot: write.sceneId.startsWith('draft/~base/') ? 'base' : write.sceneId, ms: Math.round(performance.now() - t0), mb: mb(write.glb.byteLength) });
      }
    });
    vi.mocked(io.readSceneGlbBody).mockImplementation(async (id) => {
      const t0 = performance.now();
      const body = await realRead(id);
      calls.push({ fn: 'read', slot: id.startsWith('draft/~base/') ? 'base' : id, ms: Math.round(performance.now() - t0), mb: body ? mb(body.glb.byteLength) : 0 });
      return body;
    });
    const bakes = (): number => vi.mocked(bake.bakeIntoGlb).mock.calls.length;
    const take = () => calls.splice(0, calls.length);
    try {
      let w = await open(layout);
      const ids = w.planner.store.getSnapshot().placed.map((p) => p.id);
      take();

      // 1. The integration, and the ONE write of its base (runs beside the reload).
      const integrated = await timed(async () => { await w.sw.integrate([ids[0]]); await w.viewer.whenSceneReady(); });
      const stored = await timed(() => w.sw.bases.settled());
      emit('delta.base-once', { integrateMs: integrated.ms, waitAfterIntegrateMs: stored.ms, io: take(), stats: w.sw.stats(), heapMb: heapMb() });

      // 2. Autosaves after it: a record, no bake.
      const camera = (i: number) => ({ id: `op_measure_${i}`, ts: Date.now(), schemaV: 1, kind: 'setCamera', preset: { px: i, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }, prev: null }) as never;
      for (let i = 1; i <= 3; i++) {
        await w.store.applyOp(camera(i));
        const before = bakes();
        const saved = await timed(() => w.store.flushAutosave());
        emit(`delta.autosave-${i}`, { ms: saved.ms, bakes: bakes() - before, draftBytes: io.sceneGlbBodyPointer(slot)?.size ?? null, io: take() });
      }
      const record = decodeDraftDelta((await realRead(slot))!.glb);
      emit('delta.record', { ops: record?.draft.ops.length ?? null, baseSlots: io.listBaseSlots(slot).length });

      // The former behaviour for comparison: bake and write the whole body.
      const priv = w.store as unknown as { _writeBody(slot: string, expected?: string | null): Promise<string | null> };
      const before = bakes();
      const whole = await timed(() => priv._writeBody('draft/measure-whole-body', null));
      emit('delta.whole-body-for-comparison', { ms: whole.ms, bakes: bakes() - before, io: take() });
      await io.dropSceneGlbBody('draft/measure-whole-body');

      // 3. Recovery in a new session.
      closeWorld();
      take();
      w = await open(layout);
      emit('delta.recovery', {
        openMs: w.openMs, io: take(), dirty: w.store.getSnapshot().dirty, ops: w.store.document.ops.length,
        placed: w.planner.store.getSnapshot().placed.length, audit: w.viewer.registry!.auditIdIndex(), heapMb: heapMb(),
      });

      // 4. The store refuses the next base (a full quota): the integration still works, the autosave bakes.
      refuseBases = true;
      const second = await timed(async () => { await w.sw.integrate([ids[1]]); await w.viewer.whenSceneReady(); await w.sw.bases.settled(); });
      const beforeFallback = bakes();
      const fallback = await timed(() => w.store.flushAutosave());
      emit('delta.refused-store', {
        integrateMs: second.ms, autosaveMs: fallback.ms, bakes: bakes() - beforeFallback, io: take(), stats: w.sw.stats(),
        problems: getProblems().map((p) => p.code).filter((code) => code.startsWith('autosave') || code.startsWith('draft') || code.startsWith('integrate')),
      });
    } finally {
      vi.mocked(io.writeSceneGlbBody).mockImplementation(realWrite);
      vi.mocked(io.readSceneGlbBody).mockImplementation(realRead);
    }
  }, 3_000_000);
});

describe.skipIf(!RELOAD_URL)('MEASURE plan-2492 — pure reload of the largest document (LOCAL file)', () => {
  it('open and reload from the base bytes', async () => {
    const fetched = await timed(() => fetch(RELOAD_URL!).then((r) => r.arrayBuffer()));
    const bytes = new Uint8Array(fetched.value);
    emit('reload.input', { file: decodeURIComponent(RELOAD_URL!.split('/').pop() ?? ''), ...describeBytes(bytes), fetchMs: fetched.ms });
    const w = await open(bytes);
    emit('reload.open', { ms: w.openMs, heapMb: heapMb() });
    const again = await timed(async () => {
      await w.store.reprojectFromBaseBytes();
      await w.viewer.whenSceneReady();
    });
    emit('reload.again', { ms: again.ms, heapMb: heapMb() });
  }, 3_000_000);
});
