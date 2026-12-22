// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * A draft of a plain-URL built-in never shadows a newer file of that URL.
 *
 * plan-546 gave a DOCUMENT draft (`draft/<documentId>`) the file revision it
 * was baked from and set it aside when the file moved on. The draft of a
 * built-in addressed by a plain URL (`?model=/models/x.glb`, slot
 * `draft/builtin:<encoded url>`) had no such stamp: `_resolveLoad` resumed it
 * before the file whatever the file now held, so a regenerated GLB stayed
 * hidden behind the autosave of an earlier editor visit - also in HMI mode,
 * because the boot reaches the same `openModelUrl` -> `_resolveLoad`.
 *
 * Real here: the scene store, `rv-scene-glb-io`, the pointer store, the OPFS
 * blob store, the notice bus and the Problems store. Replaced: the bake (each
 * bake is a different valid GLB, so draft shas move), the executors and `fetch`
 * (the "file on disk" is whatever `served` holds).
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
  bakeIntoGlb: vi.fn(async () => ({
    glb: h.glb(`bake${++h.bake}`),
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
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { clearAllBlobs, getBlob } from '../src/core/storage/rv-opfs-blobs';
import {
  readSceneGlbPointer,
  writeSceneGlb,
  listSceneGlbSlots,
  LS_KEY_SCENE_GLB_PREFIX,
} from '../src/core/storage/rv-scene-glb-store';
import { setAsideSlotPrefix } from '../src/core/hmi/scene/rv-scene-glb-io';
import { baseKeyOf } from '../src/core/hmi/scene/rv-scene-types';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import type { RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { RvDocumentEntry } from '../src/core/project/rv-project-types';
import {
  fakeGlb,
  installFakeDocumentProject,
  revisionOfFile,
  type FakeDocumentProject,
} from './helpers/fake-document-project';

// ─── Harness ────────────────────────────────────────────────────────────

const URL_ = '/models/cell.glb';
const BASE = { kind: 'builtin', url: URL_, label: 'Cell' } as const;
const SLOT = `draft/${baseKeyOf(BASE)}`;
const BELT_PATH = 'scenes/Belt.glb';
const BELT_ID = 'doc_belt';

/** The "file on disk" behind the URL, and the Last-Modified the server sends. */
const served: { bytes: Uint8Array; lastModified: string | null } = {
  bytes: fakeGlb('file-v1'), lastModified: null,
};

let viewer: ReturnType<typeof makeViewer>;
let project: FakeDocumentProject;
let store: SceneStore;
let urlBefore: string;

function makeViewer() {
  const v = {
    loaded: [] as RvScene[],
    availableModels: [],
    availablePublishedScenes: [],
    currentScene: null as RvScene | null,
    currentModelUrl: null as string | null,
    currentModelRoot: null as unknown,
    registry: {
      getGltfNodeNames: () => [], getGltfNodeIndex: () => -1,
      getPathForNode: () => null, getNode: () => null,
    },
    lastLoadResult: null,
    modes: { has: () => true, setMode: () => {} },
    getPlugin: () => undefined,
    loadScene: async (s: RvScene) => { v.loaded.push(s); v.currentScene = s; },
    loadEmptyScene: async () => { v.currentScene = null; },
  };
  return v;
}

function makeStore(): SceneStore {
  viewer = makeViewer();
  return new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
}

function anOp(value = 42): RvScenePrimitiveOp {
  return {
    id: `op_${value}_${Math.random().toString(36).slice(2)}`,
    ts: Date.now(), schemaV: 1, kind: 'setField',
    nodePath: 'Conv1', componentType: 'Drive', fieldName: 'TargetSpeed',
    value, prev: 0,
  } as RvScenePrimitiveOp;
}

async function flush(s: SceneStore): Promise<void> {
  await (s as unknown as { _flushAutosave(): Promise<void> })._flushAutosave();
}

/** What the last load handed the viewer: the FILE or a resumed draft body. */
function lastLoadWas(): 'file' | 'draft' {
  const base = viewer.loaded[viewer.loaded.length - 1]?.base;
  if (base?.kind !== 'builtin') throw new Error('no builtin load');
  return base.url.startsWith('blob:') ? 'draft' : 'file';
}

const setAside = (): string[] => listSceneGlbSlots(setAsideSlotPrefix(baseKeyOf(BASE)));

/** Seed a draft as an earlier editor visit would have left it. */
async function seedDraft(marker: string, baseSha?: string, updatedAt?: string): Promise<string> {
  const sha = await writeSceneGlb(SLOT, fakeGlb(marker), baseSha ? { baseSha } : {});
  if (updatedAt) {
    const key = LS_KEY_SCENE_GLB_PREFIX + SLOT;
    const raw = JSON.parse(localStorage.getItem(key)!);
    raw.updatedAt = updatedAt;
    localStorage.setItem(key, JSON.stringify(raw));
  }
  return sha;
}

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
  clearAllProblems();
  h.bake = 0;
  served.bytes = fakeGlb('file-v1');
  served.lastModified = null;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    served.bytes as unknown as BodyInit,
    { status: 200, headers: served.lastModified ? { 'Last-Modified': served.lastModified } : {} },
  ));
  project = installFakeDocumentProject({
    documents: [{ id: BELT_ID, path: BELT_PATH, name: 'Belt', section: 'scenes' }] as RvDocumentEntry[],
  });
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
  clearAllDocumentAliases();
  setOpenDocumentBase(null);
  clearSceneMutationListeners();
  localStorage.clear();
  await clearAllBlobs();
  window.history.replaceState(window.history.state, '', urlBefore);
});

// ─── Tests ──────────────────────────────────────────────────────────────

describe('a plain-URL built-in draft is stamped with the file it was made from', () => {
  it('autosave writes baseSha = sha256 of the file bytes, a rewrite keeps it', async () => {
    const fileRev = await revisionOfBytes(served.bytes);
    await store.openModelUrl(URL_, 'Cell');
    await store.applyOp(anOp(1));
    await flush(store);
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);

    await store.applyOp(anOp(2));
    await flush(store);
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);
  });
});

describe('a draft made on an older file never shadows the newer file (runtime open path)', () => {
  it('stamped draft + changed file: the FILE loads, the draft is kept aside and reported', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await store.applyOp(anOp(1));
    await flush(store);
    const draftSha = readSceneGlbPointer(SLOT)!.sha;
    store.dispose();

    // The GLB changes on disk: new content, new bytes.
    served.bytes = fakeGlb('file-v2-new-signs');

    // A later visit, e.g. `?model=/models/cell.glb&mode=hmi`.
    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('file');
    expect(readSceneGlbPointer(SLOT)).toBeNull();
    const aside = setAside();
    expect(aside).toHaveLength(1);
    expect(readSceneGlbPointer(aside[0])?.sha).toBe(draftSha);
    expect(await getBlob(draftSha)).not.toBeNull();
    expect(getProblems().some(p => p.code === 'stale-draft-set-aside')).toBe(true);
  });

  it('stamped draft + unchanged file: the draft resumes, nothing is set aside', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await store.applyOp(anOp(1));
    await flush(store);
    const draftSha = readSceneGlbPointer(SLOT)!.sha;
    store.dispose();

    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('draft');
    expect(readSceneGlbPointer(SLOT)?.sha).toBe(draftSha);
    expect(setAside()).toEqual([]);
    expect(getProblems().some(p => p.code === 'stale-draft-set-aside')).toBe(false);
  });

  it('an unstamped draft older than the file Last-Modified is set aside (the reported profile)', async () => {
    await seedDraft('old-editor-visit', undefined, '2026-11-10T10:00:00.000Z');
    served.bytes = fakeGlb('file-v2-new-signs');
    served.lastModified = new Date('2026-11-18T09:00:00.000Z').toUTCString();

    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('file');
    expect(readSceneGlbPointer(SLOT)).toBeNull();
    expect(setAside()).toHaveLength(1);
  });

  it('only a draft/builtin: slot is checked: the draft of a workspace saved in place is never set aside', async () => {
    const slot = 'draft/saved-workspace-1';
    const sha = await writeSceneGlb(slot, fakeGlb('saved-workspace-edit'), {});
    served.bytes = fakeGlb('file-v2-new-signs');
    served.lastModified = new Date('2026-11-18T09:00:00.000Z').toUTCString();
    const { setAsideStaleUrlDraft } = await import('../src/core/hmi/scene/rv-url-draft-freshness');

    const moved = await setAsideStaleUrlDraft(
      slot, slot, { revision: sha, updatedAt: '2026-11-10T10:00:00.000Z' }, BASE, undefined, false, null);

    expect(moved).toBe(false);
    expect(readSceneGlbPointer(slot)?.sha).toBe(sha);
    expect(setAside()).toEqual([]);
  });

  it('an unstamped draft with no usable Last-Modified resumes (cannot be proven stale)', async () => {
    const sha = await seedDraft('old-editor-visit', undefined, '2026-11-10T10:00:00.000Z');
    served.bytes = fakeGlb('file-v2-new-signs');

    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('draft');
    expect(readSceneGlbPointer(SLOT)?.sha).toBe(sha);
    expect(setAside()).toEqual([]);
  });

  it('a file that cannot be read resumes the draft (never hides work)', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await store.applyOp(anOp(1));
    await flush(store);
    store.dispose();

    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('', { status: 404 }));
    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('draft');
    expect(setAside()).toEqual([]);
  });
});

// ─── The editor hand-over (field finding on 4a21fcab3) ──────────────────
//
// While the asset editor is open the store's autosave is suspended; the editor
// hands back the AUTHORED tree, which replaces the bake source
// (`adoptProjectedBaseBytes`) under the SAME key the file bytes had. The stamp
// must stay the revision of the FILE the session opened on, never the hash of
// those derived bytes.

const authoredBuffer = (): ArrayBuffer => {
  const bytes = fakeGlb('authored-by-the-editor');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

/** The editor round trip: suspend, edit, give the authored tree back. */
async function editorRoundTrip(s: SceneStore): Promise<void> {
  expect(s.beginProjectionHandover()).not.toBeNull();
  await s.applyOp(anOp(7));
  s.endProjectionHandover({ authoredBytes: authoredBuffer() });
  await flush(s);
}

describe('a draft written after the editor hand-over is stamped with the FILE', () => {
  it('file bytes known (a bake ran before the editor): baseSha = the file revision', async () => {
    const fileRev = await revisionOfBytes(served.bytes);
    await store.openModelUrl(URL_, 'Cell');
    await store.applyOp(anOp(1));
    await flush(store);

    await editorRoundTrip(store);

    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);
  });

  it('editor first (file bytes never seen by the store): no stamp, never the hash of derived bytes', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await editorRoundTrip(store);

    const pointer = readSceneGlbPointer(SLOT)!;
    expect(pointer.baseSha).not.toBe(pointer.sha);
    expect(pointer.baseSha).not.toBe(await revisionOfBytes(new Uint8Array(authoredBuffer())));
    expect(pointer.baseSha).toBeUndefined();
  });

  it.each(['stamped', 'unstamped'] as const)('%s editor draft: unchanged file resumes, no Problems entry', async (kind) => {
    await store.openModelUrl(URL_, 'Cell');
    if (kind === 'stamped') { await store.applyOp(anOp(1)); await flush(store); }
    await editorRoundTrip(store);
    const draftSha = readSceneGlbPointer(SLOT)!.sha;
    store.dispose();

    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('draft');
    expect(readSceneGlbPointer(SLOT)?.sha).toBe(draftSha);
    expect(setAside()).toEqual([]);
    expect(getProblems().some(p => p.code === 'stale-draft-set-aside')).toBe(false);
  });

  it.each(['stamped', 'unstamped'] as const)('%s editor draft: a changed file is set aside', async (kind) => {
    await store.openModelUrl(URL_, 'Cell');
    if (kind === 'stamped') { await store.applyOp(anOp(1)); await flush(store); }
    await editorRoundTrip(store);
    const draftSha = readSceneGlbPointer(SLOT)!.sha;
    store.dispose();

    served.bytes = fakeGlb('file-v2-new-signs');
    served.lastModified = new Date(Date.now() + 86_400_000).toUTCString();
    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('file');
    const aside = setAside();
    expect(aside).toHaveLength(1);
    expect(readSceneGlbPointer(aside[0])?.sha).toBe(draftSha);
  });

  it('a DOCUMENT draft keeps the file revision across the hand-over too (plan-546 path)', async () => {
    const fileRev = await revisionOfFile(project, BELT_PATH);
    await store.openDocument(BELT_ID);
    await editorRoundTrip(store);

    expect(readSceneGlbPointer(`draft/${BELT_ID}`)?.baseSha).toBe(fileRev);
  });
});

// ─── The revision the workspace was OPENED on, independent of baked bytes ──
//
// Round 3 of the field check: `markFileBytes` + buffer identity did not survive
// the hand-over (the editor's bind fetches the file via `bakeBytes()`, and the
// stamp was decided later from the bake source). The revision is now remembered
// per workspace at the moment the store holds the file, and every autosave of
// that workspace carries it.

/** What the real editor does first: the bind bakes the scene to bytes (fetches the file). */
async function editorBind(s: SceneStore): Promise<void> {
  const handover = s.beginProjectionHandover();
  expect(handover).not.toBeNull();
  expect(await handover!.bakeBytes()).not.toBeNull();
  await s.applyOp(anOp(9));
  s.endProjectionHandover({ authoredBytes: authoredBuffer() });
  await flush(s);
}

describe('the stamp is the revision the workspace was opened on', () => {
  it('(a) HMI first (no earlier write), then the editor bind: baseSha = the file revision', async () => {
    const fileRev = await revisionOfBytes(served.bytes);
    await store.openModelUrl(URL_, 'Cell');

    await editorBind(store);

    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);
  });

  it('(b) a resumed draft: the probe revision of the accepted file stamps the editor round trip', async () => {
    const fileRev = await revisionOfBytes(served.bytes);
    // An earlier session left an UNSTAMPED draft; the probe accepts it (no newer Last-Modified).
    await seedDraft('old-editor-visit', undefined, '2026-11-10T10:00:00.000Z');
    await store.openModelUrl(URL_, 'Cell');
    expect(lastLoadWas()).toBe('draft');

    await editorRoundTrip(store);

    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(fileRev);
  });

  it('(c) the gap: a stamped editor draft and a replaced file with an OLDER Last-Modified is set aside', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await editorBind(store);
    const draftSha = readSceneGlbPointer(SLOT)!.sha;
    store.dispose();

    // A copy that keeps the source mtime, a restore from backup: new bytes, OLD date.
    served.bytes = fakeGlb('file-restored-from-backup');
    served.lastModified = new Date('2000-01-01T00:00:00Z').toUTCString();
    store = makeStore();
    await store.openModelUrl(URL_, 'Cell');

    expect(lastLoadWas()).toBe('file');
    const aside = setAside();
    expect(aside).toHaveLength(1);
    expect(readSceneGlbPointer(aside[0])?.sha).toBe(draftSha);
    expect(getProblems().some(p => p.code === 'stale-draft-set-aside')).toBe(true);
  });

  it('(e) a second model opened in the same store does not inherit the first one\'s revision', async () => {
    await store.openModelUrl(URL_, 'Cell');
    await editorBind(store);
    expect(readSceneGlbPointer(SLOT)?.baseSha).toBe(await revisionOfBytes(served.bytes));

    // Another model, editor first: the store never sees ITS file bytes.
    const otherUrl = '/models/other.glb';
    served.bytes = fakeGlb('another-model');
    await store.openModelUrl(otherUrl, 'Other');
    await editorRoundTrip(store);

    const otherSlot = `draft/${baseKeyOf({ kind: 'builtin', url: otherUrl, label: 'Other' })}`;
    expect(readSceneGlbPointer(otherSlot)?.baseSha).toBeUndefined();
  });
});
