// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2624 (D24): the return from the editor never fetches the model file and
 * never stamps the draft of a plain-URL built-in.
 *
 * A stamp (`baseSha`) must be the revision of the bytes the session was opened
 * on (plan-546). The editor return records a base-switch marker; an autosave that
 * ran before the marker landed fetched the file to get "the base" and stamped its
 * CURRENT revision - which hides a file that changed in between. Behaviour as on
 * main: no fetch, no stamp, the Last-Modified net stays (noting the revision at
 * open is plan-2630).
 *
 * Harness as `stale-builtin-draft.test.ts`: real scene store, glb io, pointer and
 * blob stores; replaced: the bake, the executors and `fetch`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => {
  const glb = (marker: string): Uint8Array => {
    const json = new TextEncoder().encode(JSON.stringify({
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: marker }],
    }));
    const pad = (json.byteLength + 3) & ~3;
    const out = new Uint8Array(20 + pad);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, out.byteLength, true);
    view.setUint32(12, pad, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.fill(0x20, 20);
    out.set(json, 20);
    return out;
  };
  return { bake: 0, glb };
});

vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: vi.fn(async () => ({ glb: h.glb(`bake${++h.bake}`), warnings: [], writtenReferences: [] })),
  makeRegistryBakeResolver: vi.fn(() => ({})),
  bakeRequiresFullPath: vi.fn(() => false),
}));

vi.mock('../src/core/hmi/scene/rv-scene-executors', () => ({
  applyForward: vi.fn(async () => undefined),
  applyInverse: vi.fn(async () => undefined),
  writeUserDataField: vi.fn(),
  deleteUserDataField: vi.fn(),
  reapplySchemaForComponent: vi.fn(),
}));

import { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import { readSceneGlbPointer } from '../src/core/storage/rv-scene-glb-store';
import { baseKeyOf } from '../src/core/hmi/scene/rv-scene-types';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import sceneStoreSourceFacade from '../src/core/hmi/scene/scene-store.ts?raw';
import sceneStoreSourcePart0 from '../src/core/hmi/scene/scene-store-open-lifecycle.ts?raw';
import sceneStoreSourcePart1 from '../src/core/hmi/scene/scene-store-open-owner.ts?raw';
const sceneStoreSource = [sceneStoreSourceFacade, sceneStoreSourcePart0, sceneStoreSourcePart1].join('\n');
import lockSource from '../src/core/editor/rv-document-lock.ts?raw';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { RvDocumentEntry } from '../src/core/project/rv-project-types';
import { fakeGlb, installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';

const URL_ = '/models/cell.glb';
const BASE = { kind: 'builtin', url: URL_, label: 'Cell' } as const;
const SLOT = `draft/${baseKeyOf(BASE)}`;

let project: FakeDocumentProject;
let store: SceneStore;
let fileFetches = 0;

function makeStore(): SceneStore {
  const v = {
    loaded: [] as RvScene[], availableModels: [], availablePublishedScenes: [],
    currentScene: null as RvScene | null, currentModelUrl: null as string | null, currentModelRoot: null as unknown,
    registry: { getGltfNodeNames: () => [], getGltfNodeIndex: () => -1, getPathForNode: () => null, getNode: () => null },
    lastLoadResult: null,
    modes: { has: () => true, setMode: () => {} },
    getPlugin: () => undefined,
    loadScene: async (s: RvScene) => { v.loaded.push(s); v.currentScene = s; },
    loadEmptyScene: async () => { v.currentScene = null; },
  };
  return new SceneStore(v as unknown as ConstructorParameters<typeof SceneStore>[0]);
}

const anOp = (value: number): RvScenePrimitiveOp => ({
  id: `op_${value}_${Math.random().toString(36).slice(2)}`, ts: Date.now(), schemaV: 1, kind: 'setField',
  nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed', value, prev: 0,
}) as RvScenePrimitiveOp;

const authored = (): ArrayBuffer => {
  const bytes = fakeGlb('authored-by-the-editor');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const flush = (s: SceneStore): Promise<void> => (s as unknown as { _flushAutosave(): Promise<void> })._flushAutosave();

beforeEach(async () => {
  localStorage.clear();
  await clearAllBlobs();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearSceneSyncNotices();
  clearAllProblems();
  h.bake = 0;
  fileFetches = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).endsWith(URL_)) fileFetches++;
    return new Response(fakeGlb('file-v1') as unknown as BodyInit, { status: 200 });
  });
  project = installFakeDocumentProject({ documents: [] as RvDocumentEntry[] });
  store = makeStore();
});

afterEach(async () => {
  vi.restoreAllMocks();
  store.dispose();
  clearSceneSyncNotices();
  clearAllProblems();
  project.restore();
  resetProjectStore();
  clearAllScenes();
  localStorage.clear();
  await clearAllBlobs();
});

describe('plan-2624 D24 — the return from the editor fetches no file and stamps nothing', () => {
  it('release with the authored bytes, autosave right after: no file fetch, no baseSha', async () => {
    await store.openModelUrl(URL_, 'Cell');
    const before = fileFetches;
    expect(store.beginProjectionHandover()).not.toBeNull();
    await store.applyOp(anOp(7));
    store.endProjectionHandover({ authoredBytes: authored() });
    await flush(store);
    await store.document.runExclusive(async () => {});

    expect(store.document.ops.some((op) => op.kind === 'editorReturn'), 'the return is recorded').toBe(true);
    expect(fileFetches - before, 'the return fetched the model file').toBe(0);
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBeUndefined();
  });

  it('the binder\'s way (record, then release): no file fetch, no baseSha', async () => {
    await store.openModelUrl(URL_, 'Cell');
    const before = fileFetches;
    const handover = store.beginProjectionHandover()!;
    await store.applyOp(anOp(8));
    expect(await handover.returnAuthored!(authored())).toBeNull();
    handover.release();
    await flush(store);

    expect(fileFetches - before).toBe(0);
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBeUndefined();
  });

  it('the binder\'s way with the file known (the bind baked the scene): the draft after the return carries the FILE\'s revision, without a new fetch', async () => {
    await store.openModelUrl(URL_, 'Cell');
    const handover = store.beginProjectionHandover()!;
    // What the real editor does first: the bind bakes the scene, which reads the file once.
    expect(await handover.bakeBytes()).not.toBeNull();
    const afterBind = fileFetches;
    await store.applyOp(anOp(8));
    expect(await handover.returnAuthored!(authored())).toBeNull();
    handover.release();
    await flush(store);

    expect(fileFetches - afterBind, 'the return fetched the model file').toBe(0);
    // plan-546: a draft is stamped with the revision of the file the session was opened
    // on, whatever form it is written in - else a replaced file is not noticed on reload.
    const fileRev = await revisionOfBytes(await (await fetch(URL_)).arrayBuffer());
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);
  });

  it('P1c R5 a return the document refuses: no fall back to the file (no fetch, no stamp); the binding and the bytes stay; a save is refused visibly', async () => {
    await store.openModelUrl(URL_, 'Cell');
    const before = fileFetches;
    expect(store.beginProjectionHandover()).not.toBeNull();
    await store.applyOp(anOp(9));
    const sw = await store.baseSwitch() as unknown as { pendingReturn?: { bytes: ArrayBuffer | null } | null };
    const doc = store.document as unknown as { _canApply?: () => boolean };
    const canApply = doc._canApply;
    doc._canApply = () => false;
    try {
      const bytes = authored();
      store.endProjectionHandover({ authoredBytes: bytes });
      await store.document.runExclusive(async () => {});
      await flush(store);

      expect(store.document.ops.some((op) => op.kind === 'editorReturn'), 'nothing recorded').toBe(false);
      expect(fileFetches - before, 'a writer fell back to the model file').toBe(0);
      expect(readSceneGlbPointer(SLOT)?.baseSha).toBeUndefined();
      expect(store.projectionSuspended, 'the binding is released only by a confirmed recording').toBe(true);
      expect(sw.pendingReturn?.bytes, 'the editor\'s bytes are kept').toBe(bytes);
      expect(getProblems().map((p) => p.title)).toContain('Return from editor failed');
      // A writer that asks now is told, it neither waits nor writes the file's state.
      await expect(store.save()).rejects.toThrow(/return from the editor/i);
      expect(fileFetches - before).toBe(0);
      expect(store.projectionSuspended).toBe(true);
    } finally {
      doc._canApply = canApply;
    }
  });

  it('R2-5 the module cannot be loaded: the failure is shown through the Problems store itself, not through another lazy chunk; owed and locked', async () => {
    await store.openModelUrl(URL_, 'Cell');
    const s = store as unknown as { _baseSwitch: unknown; baseSwitch(): Promise<unknown> };
    expect(s._baseSwitch, 'the module has not been asked for in this store').toBeNull();
    s.baseSwitch = () => Promise.reject(new Error('the chunk could not be loaded (test)'));
    expect(store.beginProjectionHandover()).not.toBeNull();
    store.endProjectionHandover({ authoredBytes: authored() });
    await store.document.runExclusive(async () => {});
    await vi.waitFor(() => expect(getProblems().map((p) => p.title)).toContain('Return from editor failed'));
    expect(store.projectionSuspended).toBe(true);
    expect(store.replaceLockOwner?.kind).toBe('editor-return');
    // The test runner cannot make a second chunk fail to load, so the route is pinned in the
    // source: the store reports with the Problems store (in the start bundle of the viewer),
    // never through its lazy sibling, which the failed module depends on. The reporter
    // sits in the lock vocabulary (`rv-document-lock.ts`, a start-bundle leaf).
    expect(sceneStoreSource).not.toMatch(/reportReturnNotTaken\(/);
    expect(sceneStoreSource).toMatch(/\.catch\(reportEditorReturnNotTaken\)/);
    expect(lockSource).toMatch(/import\('\.\.\/hmi\/problems-store'\)[^;]*Return from editor failed/s);
  });
});