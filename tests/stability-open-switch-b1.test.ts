// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Stability test 2026-12-09, B1 — empty scene after a project switch.
 *
 * The switch unloaded the model (`unloadForProjectSwitch`) but left the
 * cross-mode "what is on screen" handle (`getOpenDocumentBase()`) naming the old
 * document. The dashboard card compared only that handle's document id, so a
 * card was taken for "already open" — the dashboard closed and the user stayed
 * on the empty scene. Two ways led there, both pinned below:
 *
 *  1. back into the old project, click the document that was open before;
 *  2. the same document id in another project (Private carries such ids).
 *
 * Fix: the unload clears the handle, and "already open" compares project AND
 * document (Thomas, 2026-12-09) — `isDocumentAlreadyOpen`.
 *
 * Harness: `document-open-remembers-session.test.ts`'s (real `SceneStore.openDocument`
 * against a fake browser project; body store, bake and executors stubbed).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>() }));

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => {
    const glb = h.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
  }),
  writeSceneGlbBody: vi.fn(async () => ({ revision: 'rev1', target: 'opfs' as const })),
  dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: vi.fn(async () => ({
    glb: new Uint8Array([0x67, 0x6c, 0x54, 0x46, 1, 2, 3, 4]),
    warnings: [],
    writtenReferences: [],
  })),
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
import * as glbIo from '../src/core/hmi/scene/rv-scene-glb-io';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { getOpenDocumentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { isDocumentAlreadyOpen } from '../src/core/hmi/projects/document-already-open';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';

const PRJ_A = 'prj_stability_a';
const PRJ_B = 'prj_stability_b';
/** The SAME id in both projects — the duplicate the test found in Private. */
const SHARED_ID = 'doc_shared';

function makeViewer() {
  const v = {
    availableModels: [{ url: '/models/Demo.glb', label: 'Demo' }],
    availablePublishedScenes: [],
    currentScene: null as RvScene | null,
    currentModelUrl: null as string | null,
    currentModelRoot: null as unknown,
    registry: {
      getGltfNodeNames: () => [], getGltfNodeIndex: () => -1,
      getPathForNode: () => null, getNode: () => null,
    },
    lastLoadResult: null,
    modes: { has: () => true, setMode: () => {}, activeMode: 'hmi' },
    getPlugin: () => undefined,
    loadScene: vi.fn(async (s: RvScene) => {
      v.currentScene = s;
      v.currentModelUrl = s.base.kind === 'builtin' ? s.base.url : null;
    }),
    loadEmptyScene: vi.fn(async () => { v.currentScene = null; v.currentModelUrl = null; }),
  };
  return v;
}

let project: FakeDocumentProject;
let store: SceneStore;
let viewer: ReturnType<typeof makeViewer>;
let urlBefore: string;

function installProject(id: string): FakeDocumentProject {
  return installFakeDocumentProject({
    id,
    documents: [{ id: SHARED_ID, path: `scenes/${id}.glb`, name: `Cell ${id}`, section: 'scenes' }],
  });
}

beforeEach(() => {
  urlBefore = window.location.href;
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  h.bodies.clear();
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(new ArrayBuffer(8), { status: 200 }),
  );
  project = installProject(PRJ_A);
  viewer = makeViewer();
  store = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
});

afterEach(() => {
  vi.restoreAllMocks();
  store.dispose();
  project.restore();
  resetProjectStore();
  clearAllScenes();
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  localStorage.clear();
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('B1 — the open-document handle after a project switch', () => {
  it('rejects a return and a save across projects with the same document id', async () => {
    const { sameDocumentBase } = await import('../src/core/editor/active-asset-store');
    await store.openDocument(SHARED_ID);
    const handover = store.beginProjectionHandover()!;
    expect(handover.base).toMatchObject({ projectId: PRJ_A, documentId: SHARED_ID });
    project.restore();
    project = installProject(PRJ_B);
    expect(await store.save()).toBe('target-changed');
    expect(project.writes).toEqual([]);
    await store.openDocument(SHARED_ID);
    expect(sameDocumentBase(handover.base, store.documentIdentity())).toBe(false);
    expect(isDocumentAlreadyOpen(store, handover.base, PRJ_B, SHARED_ID)).toBe(false);
    handover.release({ authoredBytes: new ArrayBuffer(8) });
    expect(store.returnOwed).toBe(false);
    expect(store.projectionSuspended).toBe(false);
  });

  it('an opened document names its project; the card counts as already open there', async () => {
    await store.openDocument(SHARED_ID);
    expect(store.documentProjectId()).toBe(PRJ_A);
    expect(getOpenDocumentBase()).toMatchObject({ kind: 'document', documentId: SHARED_ID });
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_A, SHARED_ID)).toBe(true);
  });

  it('after unloadForProjectSwitch the handle is null and nothing counts as open', async () => {
    await store.openDocument(SHARED_ID);
    const out = await store.unloadForProjectSwitch();
    expect(out.unloaded).toBe(true);
    expect(getOpenDocumentBase()).toBeNull();
    expect(store.documentIdentity()).toBeNull();
    expect(store.documentProjectId()).toBeNull();
  });

  it('with nothing loaded the unload still clears a stale handle', async () => {
    setOpenDocumentBase({ kind: 'document', documentId: SHARED_ID, path: '', name: 'stale' });
    const out = await store.unloadForProjectSwitch();
    expect(out).toMatchObject({ unloaded: false, reason: 'nothing-loaded' });
    expect(getOpenDocumentBase()).toBeNull();
  });

  it('way 1 — back into the old project: its card is not "already open", it opens', async () => {
    await store.openDocument(SHARED_ID);
    await store.unloadForProjectSwitch();           // switch A → B unloads
    project.restore();
    project = installProject(PRJ_B);
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_B, SHARED_ID)).toBe(false);
    project.restore();                              // … and back to A
    project = installProject(PRJ_A);
    // The card of the document that was open before: not "already open" …
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_A, SHARED_ID)).toBe(false);
    // … so the card's open path runs, and the document is on screen again.
    const loadsBefore = viewer.loadScene.mock.calls.length;
    await store.openDocument(SHARED_ID);
    expect(viewer.loadScene.mock.calls.length).toBe(loadsBefore + 1);
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_A, SHARED_ID)).toBe(true);
  });

  it('the unload writes nothing into either project', async () => {
    await store.openDocument(SHARED_ID);
    const writesBefore = project.writes.length;
    const bodyWritesBefore = vi.mocked(glbIo.writeSceneGlbBody).mock.calls.length;
    await store.unloadForProjectSwitch();
    expect(project.writes.length).toBe(writesBefore);
    expect(vi.mocked(glbIo.writeSceneGlbBody).mock.calls.length).toBe(bodyWritesBefore);
  });

  it('way 2 — the same id in another project is another document', async () => {
    await store.openDocument(SHARED_ID);
    // A switch whose unload was refused (editor projection, file replace) leaves
    // the old document on screen while project B, carrying the same id, is open.
    project.restore();
    project = installProject(PRJ_B);
    expect(sameIdOnScreen()).toBe(true);
    expect(store.documentProjectId()).toBe(PRJ_A);
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_B, SHARED_ID)).toBe(false);
    // In its own project the same document still is "already open".
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_A, SHARED_ID)).toBe(true);
  });

  it('the handle alone is not enough: a stale handle without a loaded document is not open', () => {
    setOpenDocumentBase({ kind: 'document', documentId: SHARED_ID, path: '', name: 'stale' });
    expect(isDocumentAlreadyOpen(store, getOpenDocumentBase(), PRJ_A, SHARED_ID)).toBe(false);
  });
});

function sameIdOnScreen(): boolean {
  const base = getOpenDocumentBase() as { documentId?: string } | null;
  return base?.documentId === SHARED_ID;
}
