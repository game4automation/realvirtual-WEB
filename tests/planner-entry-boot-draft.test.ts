// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-386 §9.4 — the transient workspace seam.
 *
 * ## Why the guards are pre-filled
 *
 * Every "leaves nothing behind" assertion here runs against storage that
 * **already has the visitor's data in it**. Asserting on an empty localStorage
 * would pass for the wrong reason: a store that writes nothing and a store that
 * writes the right thing to a key nobody looked at are indistinguishable when
 * you start from nothing. The defect this seam fixes is not "something appears"
 * — it is "the visitor's own active-scene pointer and draft are *overwritten*"
 * (R5), and only a pre-filled fixture can see that.
 *
 * ## Why the GLB io and the bake are mocked
 *
 * Since plan-397 the autosave writes a GLB body through `rv-scene-glb-io`, not
 * an op log into localStorage. A test that only watched localStorage would have
 * declared this seam correct while the real persistence path ran happily
 * underneath it. Mocking both modules turns "did anything get persisted" into a
 * call count that covers the new path and the old one at once.
 *
 * `rv-scene-executors` is mocked for the same reason in reverse: this file is
 * about persistence, not about what an op does to a scene graph, and a real
 * executor would need a real viewer.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nodeRegistryDouble } from './fixtures/node-registry-double';

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async () => null),
  writeSceneGlbBody: vi.fn(async () => ({ revision: 'rev1', target: 'opfs' })),
  dropSceneGlbBody: vi.fn(async () => undefined),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: vi.fn(async () => ({ glb: new Uint8Array([1, 2, 3, 4]), warnings: [] })),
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
import { makeDraftScene, type RvScene } from '../src/core/hmi/scene/rv-scene-types';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import { writeSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
// plan-716 Phase 3: the two "transient becomes persistent" cases convert into a
// DOCUMENT now. The transient seam itself is untouched — see the block comment
// at those two cases.
import { documentsOf } from '../src/core/project/rv-project-documents';
import { resetProjectStore } from '../src/core/project/project-store';
import { installFakeDocumentProject } from './helpers/fake-document-project';

const LS_ACTIVE = 'rv-scenes/active';
const LS_DRAFT_EMPTY = 'rv-scenes/draft/empty';
const LS_SCENE_DRAFT = 'rv-scenes/scene-draft/scn_mine';

/** What the visitor had before anyone sent him a link. */
const PRE_ACTIVE = JSON.stringify({ id: 'scn_mine' });
const PRE_DRAFT = JSON.stringify({ marker: 'the visitor own draft' });

function sharedScene(name = 'Pick & Place Cell'): RvScene {
  return makeDraftScene({ kind: 'builtin', url: 'https://files.example.test/cell.glb', label: name }, name);
}

interface FakeViewer {
  loadScene: (s: RvScene) => Promise<void>;
  getPlugin: <T>(id: string) => T | undefined;
  availableModels: { url: string; label: string }[];
  availablePublishedScenes: unknown[];
  currentScene: RvScene | null;
  currentModelUrl: string | null;
  currentModelRoot: unknown;
  registry: unknown;
  lastLoadResult: unknown;
  modes: { has: (id: string) => boolean; setMode: (id: string) => void };
  loaded: RvScene[];
  failNextLoad: boolean;
}

function makeViewer(): FakeViewer {
  const v: FakeViewer = {
    loaded: [],
    failNextLoad: false,
    availableModels: [],
    availablePublishedScenes: [],
    currentScene: null,
    currentModelUrl: 'https://files.example.test/cell.glb',
    currentModelRoot: null,
    registry: nodeRegistryDouble(),
    lastLoadResult: null,
    modes: { has: () => true, setMode: vi.fn() },
    loadScene: vi.fn(async (s: RvScene) => {
      if (v.failNextLoad) { v.failNextLoad = false; throw new Error('that GLB could not be parsed'); }
      v.loaded.push(s);
      v.currentScene = s;
    }),
    getPlugin: () => undefined,
  };
  return v;
}

function makeStore(viewer: FakeViewer): SceneStore {
  return new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
}

function anOp(): RvScenePrimitiveOp {
  return {
    id: `op_${Math.random().toString(36).slice(2)}`,
    ts: Date.now(),
    schemaV: 1,
    kind: 'setField',
    nodePath: 'Root/Thing',
    componentType: 'Drive',
    fieldName: 'speed',
    value: 42,
  } as RvScenePrimitiveOp;
}

/** Everything the seam must not touch, captured verbatim. */
function storageFingerprint(): Record<string, string | null> {
  return {
    active: localStorage.getItem(LS_ACTIVE),
    draftEmpty: localStorage.getItem(LS_DRAFT_EMPTY),
    sceneDraft: localStorage.getItem(LS_SCENE_DRAFT),
  };
}

let viewer: FakeViewer;
let store: SceneStore;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LS_ACTIVE, PRE_ACTIVE);
  localStorage.setItem(LS_DRAFT_EMPTY, PRE_DRAFT);
  localStorage.setItem(LS_SCENE_DRAFT, PRE_DRAFT);
  vi.mocked(writeSceneGlbBody).mockClear();
  // `_ensureBaseBytes` fetches the base GLB before it can bake anything. The
  // bytes are irrelevant here — the bake is mocked — but the fetch has to
  // succeed or every persistence assertion would pass for the wrong reason.
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(new ArrayBuffer(8), { status: 200 }),
  );
  vi.useFakeTimers();
  viewer = makeViewer();
  store = makeStore(viewer);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  store.dispose();
});

it('planner entry keeps the previous draft and owner byte-identical through autosave', async () => {
  const before = storageFingerprint();
  await store.openPlannerEntryEmpty();
  expect(viewer.loaded).toHaveLength(1);
  expect(viewer.loaded[0].base).toEqual({ kind: 'empty' });
  expect(store.isTransient()).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(storageFingerprint()).toEqual(before);
  expect(writeSceneGlbBody).not.toHaveBeenCalled();
});
