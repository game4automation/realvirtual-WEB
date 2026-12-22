// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * An explicit `?scene=empty` starts EMPTY. The autosaved draft of the empty
 * base (`draft/empty`) is set aside under `draft/~stale/empty/<sha12>` - never
 * deleted, at most one copy - instead of being resumed. A plain open of the
 * empty base (crash recovery) still resumes it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
import { clearAllBlobs, getBlob } from '../src/core/storage/rv-opfs-blobs';
import { writeSceneGlb, readSceneGlbPointer, listSceneGlbSlots } from '../src/core/storage/rv-scene-glb-store';
import { setAsideSlotPrefix } from '../src/core/hmi/scene/rv-scene-glb-io';
import { fakeGlb } from './helpers/fake-document-project';

const DRAFT = 'draft/empty';

let loaded: RvScene[];
let store: SceneStore;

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

const asideSlots = () => listSceneGlbSlots(setAsideSlotPrefix('empty'));
const lastBase = () => loaded[loaded.length - 1]?.base.kind;

let urlBefore: string;
beforeEach(async () => {
  urlBefore = window.location.href;
  localStorage.clear();
  await clearAllBlobs();
  clearAllScenes();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  store = makeStore();
});

afterEach(async () => {
  store.dispose();
  clearAllScenes();
  clearSceneMutationListeners();
  localStorage.clear();
  await clearAllBlobs();
  window.history.replaceState(window.history.state, '', urlBefore);
});

describe('openEmpty({ fresh: true }) - explicit ?scene=empty', () => {
  it('starts empty and keeps the old draft in the aside slot', async () => {
    const sha = await writeSceneGlb(DRAFT, fakeGlb('old-layout'));

    await store.openEmpty({ fresh: true });

    expect(lastBase()).toBe('empty');
    expect(readSceneGlbPointer(DRAFT)).toBeNull();
    const aside = asideSlots();
    expect(aside).toHaveLength(1);
    expect(readSceneGlbPointer(aside[0])?.sha).toBe(sha);
    expect(await getBlob(sha)).not.toBeNull();
  });

  it('a second fresh start keeps the first aside copy; at most five stay', async () => {
    const shas: string[] = [];
    for (let i = 0; i < 7; i++) {
      shas.push(await writeSceneGlb(DRAFT, fakeGlb(`layout-${i}`)));
      await store.openEmpty({ fresh: true });
      if (i === 1) expect(asideSlots().map(s => readSceneGlbPointer(s)?.sha).sort()).toEqual(shas.slice(0, 2).sort());
    }
    const kept = asideSlots().map(s => readSceneGlbPointer(s)?.sha);
    expect(kept).toHaveLength(5);
    expect(kept).toContain(shas[6]);
  });

  it('is a plain empty open when there is no draft', async () => {
    await store.openEmpty({ fresh: true });
    expect(lastBase()).toBe('empty');
    expect(asideSlots()).toHaveLength(0);
  });

  it('a plain openEmpty() still resumes the draft (crash recovery)', async () => {
    await writeSceneGlb(DRAFT, fakeGlb('old-layout'));

    await store.openEmpty();

    expect(lastBase()).toBe('builtin');
    expect(readSceneGlbPointer(DRAFT)).not.toBeNull();
    expect(asideSlots()).toHaveLength(0);
  });
});

// LOP #626: the boot routes `?scene=` before `?doc=` (boot-start-model.ts, on purpose: the alias
// redirect of an old `?scene=scn_…` bookmark has to win). So an empty workspace that writes
// `scene=empty` and leaves a previous `doc=` standing boots EMPTY on every reload although the
// URL names a document. The URL a reload boots from must name exactly one identity.
describe('the empty workspace URL drops a previous ?doc= (LOP #626)', () => {
  const params = () => new URLSearchParams(window.location.search);
  const startAt = (search: string) => window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}`);

  it.each([
    ['openEmpty({ fresh: true }) - explicit ?scene=empty', () => store.openEmpty({ fresh: true })],
    ['openEmpty() - resumed empty draft', () => store.openEmpty()],
    ['openScratch() - transient scratch workspace', () => store.openScratch()],
    ['newEmpty() without a writable project', () => store.newEmpty()],
  ])('%s leaves scene=empty and no doc=', async (_name, open) => {
    startAt('?doc=doc_previous&mode=planner&option=keep');

    await open();

    expect(params().get('scene')).toBe('empty');
    expect(params().has('doc')).toBe(false);
    expect(params().get('mode')).toBe('planner');
  });
});
