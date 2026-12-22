// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2677 9.8 — `?fresh=1` opens a document from its file and leaves its draft byte-identical.
 *
 * A current draft (`draft/<documentId>`, stamped with the file's revision) would normally be resumed.
 * Under fresh the FILE is loaded, the draft pointer and bytes stay exactly as they were — also after
 * an edit, because no autosave runs — and nothing is set aside. Harness as in stale-document-draft:
 * the real scene GLB io, pointer store and OPFS blob store; only the bake and the executors are fakes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { clearAllBlobs, getBlob } from '../src/core/storage/rv-opfs-blobs';
import { readSceneGlbPointer, writeSceneGlb, listSceneGlbSlots } from '../src/core/storage/rv-scene-glb-store';
import { setAsideSlotPrefix } from '../src/core/hmi/scene/rv-scene-glb-io';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { _setFreshLoadForTests } from '../src/core/engine/rv-fresh-load';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { RvDocumentEntry } from '../src/core/project/rv-project-types';
import { fakeGlb, installFakeDocumentProject, revisionOfFile, type FakeDocumentProject } from './helpers/fake-document-project';

const BELT_PATH = 'scenes/Belt.glb';
const BELT_ID = 'doc_belt';
const DRAFT = `draft/${BELT_ID}`;

let loaded: RvScene[] = [];
function makeStore(): SceneStore {
  loaded = [];
  const viewer = {
    availableModels: [], availablePublishedScenes: [], currentScene: null as RvScene | null,
    currentModelUrl: null, currentModelRoot: null, lastLoadResult: null,
    registry: { getGltfNodeNames: () => [], getGltfNodeIndex: () => -1, getPathForNode: () => null, getNode: () => null },
    modes: { has: () => true, setMode: () => {} },
    getPlugin: () => undefined,
    loadScene: async (s: RvScene) => { loaded.push(s); viewer.currentScene = s; },
    loadEmptyScene: async () => { viewer.currentScene = null; },
  };
  return new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
}
/** A resumed draft reaches the viewer as a `blob:` body, the file as its project url. */
function lastLoadWas(): 'file' | 'draft' {
  const base = loaded.at(-1)?.base;
  if (base?.kind !== 'builtin') throw new Error('no builtin load');
  return base.url.startsWith('blob:') ? 'draft' : 'file';
}
const anOp = (): RvScenePrimitiveOp => ({
  id: `op_${Math.random().toString(36).slice(2)}`, ts: Date.now(), schemaV: 1, kind: 'setField',
  nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed', value: 42, prev: 0,
} as RvScenePrimitiveOp);

let project: FakeDocumentProject;
let store: SceneStore;
let urlBefore: string;
let draftSha: string;

beforeEach(async () => {
  urlBefore = window.location.href;
  localStorage.clear();
  await clearAllBlobs();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearSceneSyncNotices();
  h.bake = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    (project.files.get(BELT_PATH) ?? new Uint8Array(8)) as unknown as BodyInit, { status: 200 }));
  project = installFakeDocumentProject({
    documents: [{ id: BELT_ID, path: BELT_PATH, name: 'Belt', section: 'scenes' }] as RvDocumentEntry[],
  });
  // A current draft: stamped with the file revision, so a normal open resumes it.
  draftSha = await writeSceneGlb(DRAFT, fakeGlb('mine'), { baseSha: (await revisionOfFile(project, BELT_PATH))! });
  store = makeStore();
});

afterEach(async () => {
  _setFreshLoadForTests(null);
  vi.restoreAllMocks();
  store.dispose();
  clearSceneSyncNotices();
  project.restore();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  localStorage.clear();
  await clearAllBlobs();
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('plan-2677 9.8 a draft under ?fresh=1', () => {
  it('opens the file; the draft pointer and bytes stay byte-identical, also after an edit', async () => {
    const pointer = readSceneGlbPointer(DRAFT);
    const bytes = new Uint8Array(await (await getBlob(draftSha))!.arrayBuffer());
    _setFreshLoadForTests(true);

    await store.openDocument(BELT_ID);
    expect(lastLoadWas()).toBe('file');

    await store.applyOp(anOp());
    await store.flushAutosave();
    expect(readSceneGlbPointer(DRAFT)).toEqual(pointer);
    expect(new Uint8Array(await (await getBlob(draftSha))!.arrayBuffer())).toEqual(bytes);
    expect(listSceneGlbSlots(setAsideSlotPrefix(BELT_ID))).toEqual([]);
    // Nothing persists the edit, so a reload would lose it: the unload guard has to say so.
    expect(store.hasUnpersistedWork()).toBe(true);
  });

  it('without fresh the same draft is resumed as before', async () => {
    await store.openDocument(BELT_ID);
    expect(lastLoadWas()).toBe('draft');
  });
});
