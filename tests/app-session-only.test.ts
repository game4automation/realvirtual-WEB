// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 P1b A — "session only": a project declares `app.sessionOnly` and the page keeps NOTHING.
 *
 * Pinned here:
 *  1. The manifest field decides EARLY (when the project is resolved, before hydrate, restore and any draft
 *     decision), also with competing URL parameters and prefilled stores; without the field nothing changes.
 *  2. No write, no delete, no read of foreign data on every inventoried route: localStorage families (scene
 *     drafts and pointers, resume, recents, last project/model), IndexedDB drafts (frames, shelf, strict
 *     discard, autosave class), OPFS blobs and the scene GLB store, the FMU draft cache, the CAD cache
 *     (which keeps its replay bytes in memory instead), remembered folder/file handles, banners.
 *  3. Foreign data stays byte-identical and is not offered.
 *  4. The unload question: clean, edited, undone back to the clean point, after a download, after a failed
 *     download, after a reset.
 *
 * `tests/fresh-load-*.test.ts` pin the `?fresh=1` routes this policy reuses (draft read/write, blob cache).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetSessionPolicyForTest, attachSessionDirtyProbe, getSessionBytes, holdProfileSessionOnly, isSessionBlockedKey,
  isSessionOnly, markSessionClean, markSessionDirty, noteSessionDocumentReplaced, putSessionBytes,
  sessionHasUnsavedWork, setManifestSessionOnly,
} from '../src/core/rv-session-policy';
import { isFreshLoad } from '../src/core/engine/rv-fresh-load';
import { applyAppProfile, appProfileSessionOnly, _resetAppProfileForTest } from '../src/core/rv-app-profile';
import { listLocalStorageKeys, readLocalStorage, removeLocalStorage, writeLocalStorage } from '../src/core/rv-safe-storage';
import {
  RvDraftAutosave, __clearDraftStoresForTests, clearDocumentDraft, clearDocumentDraftsForProject, discardShelvedDocumentDraft,
  listAllDocumentDrafts, listShelvedDocumentDrafts, loadDocumentDraft, rootFrame, saveDocumentDraft, shelveDocumentDraft,
  unshelveDocumentDraft, type RvDocumentDraftInput,
} from '../src/core/ops/rv-document-drafts';
import { clearDocumentDraftFramesStrict } from '../src/core/ops/rv-document-drafts-discard';
import { clearAllBlobs, getBlob, listBlobs, putBlob, sha256OfBlob } from '../src/core/storage/rv-opfs-blobs';
import { deleteSceneGlb, listSceneGlbIds, readSceneGlb, readSceneGlbPointer, writeSceneGlb } from '../src/core/storage/rv-scene-glb-store';
import { getCadGlb, hasCadGlb, putCadGlb } from '../src/core/import/rv-cad-glb-cache';
import { putDraftFmuPackage } from '../src/core/editor/rv-asset-draft-storage';
import { LS_KEY_LAST_PROJECT, ProjectStore, resetProjectStore, type SceneStoreLike } from '../src/core/project/project-store';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { recordRecentForOpen, readRecents, clearRecents } from '../src/core/project/rv-project-recents-store';
import { rememberSession, readRememberedSession } from '../src/core/project/rv-project-resume-store';
import { onSceneSyncNotice, reportAutosaveError, reportStaleDraft, reportDraftRestored, clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { getHandle, putHandle } from '../src/core/engine/rv-local-filesystem';
import { getProjectStore } from '../src/core/project/project-store';
import { persistImportedGlb } from '../src/core/import/rv-import-persistence';
import { clearAllScenes, listMetas, writeScene } from '../src/core/hmi/scene/rv-scene-storage';
import { __resetWorkspaceMigrationForTests, isScenesMigrationDone } from '../src/core/project/rv-workspace-migration';
import { RV_SCENE_SCHEMA_VERSION } from '../src/core/hmi/scene/rv-scene-types';

const PROJECT_ID = 'prj_session_only';
const FOREIGN_KEYS: Record<string, string> = {
  'rv-scenes/draft/builtin:foreign': '{"foreign":1}',
  'rv-scenes/active': 'scn_foreign',
  'rv-scenes-index': '[]',
  'rv-scene-glb/draft/doc_foreign': '{"sha":"' + 'a'.repeat(64) + '","size":3,"updatedAt":"x"}',
  'rv-project/last': '{"backend":"bundled","projectId":"prj_foreign"}',
  'rv-project/recent-documents': '{"v":2,"items":[]}',
  'rv-project/resume/prj_foreign': '{"asset":"doc_x","mode":"editor"}',
  'rv-webviewer-last-model': 'https://foreign.test/last.glb',
  'rv-document-modes': 'x',
};

function snapshotLocal(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const key of Object.keys(FOREIGN_KEYS)) out[key] = globalThis.localStorage.getItem(key);
  return out;
}

function seedForeign(): void {
  for (const [key, value] of Object.entries(FOREIGN_KEYS)) globalThis.localStorage.setItem(key, value);
}

function manifestOf(app?: unknown) {
  return {
    schemaVersion: 2, id: PROJECT_ID, name: 'Session only', ...(app === undefined ? {} : { app }),
    documents: [{ id: 'doc_start', name: 'Start', path: 'scenes/Start.glb', section: 'scenes' }],
  };
}

function bundledPublishing(manifest: object): BundledBackend {
  return new BundledBackend({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.endsWith('project.json')) return { ok: false, status: 404, json: async () => null } as unknown as Response;
      return { ok: true, status: 200, json: async () => manifest } as unknown as Response;
    }) as typeof fetch,
  });
}

const draftInput = (id: string): RvDocumentDraftInput => ({
  frame: rootFrame(PROJECT_ID, id),
  shell: { id, name: id, base: { kind: 'document', documentId: id, path: `scenes/${id}.glb`, name: id }, createdAt: 1 },
  ops: [{ id: `op_${id}`, ts: 1, schemaV: 1, kind: 'createNode', nodePath: `${id}/Node`,
    transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] } }],
});

beforeEach(async () => {
  _resetSessionPolicyForTest();
  _resetAppProfileForTest();
  clearSceneSyncNotices();
  globalThis.localStorage.clear();
  await __clearDraftStoresForTests();
  await clearAllBlobs();
});

afterEach(async () => {
  _resetSessionPolicyForTest();
  _resetAppProfileForTest();
  history.replaceState(null, '', location.pathname);
  globalThis.localStorage.clear();
  await __clearDraftStoresForTests();
  await clearAllBlobs();
});

describe('the policy and where it comes from', () => {
  it('only a literal true in app.sessionOnly counts; unknown app members are not its business', () => {
    for (const value of [undefined, null, {}, { sessionOnly: false }, { sessionOnly: 'true' }, { sessionOnly: 1 }, 'x']) {
      setManifestSessionOnly({ app: value });
      expect(isSessionOnly(), JSON.stringify(value)).toBe(false);
    }
    setManifestSessionOnly({ app: { sessionOnly: true, futureField: { a: 1 } } });
    expect(isSessionOnly()).toBe(true);
    setManifestSessionOnly(null);
    expect(isSessionOnly()).toBe(false);
  });

  it('an app profile mirrors it for the runtime, as a union of owners with its own release', () => {
    const identity = { projectId: PROJECT_ID, documentId: 'doc_start' };
    const a = applyAppProfile('a', { sessionOnly: true }, identity);
    const b = applyAppProfile('b', { sessionOnly: true }, identity);
    const plain = applyAppProfile('c', { hiddenUi: ['x'] }, identity);
    expect(appProfileSessionOnly()).toBe(true);
    a(); a();
    expect(isSessionOnly()).toBe(true);
    b();
    expect(isSessionOnly()).toBe(false);
    plain();
    // The manifest and a profile are independent holders: either one suffices.
    setManifestSessionOnly({ app: { sessionOnly: true } });
    const c = applyAppProfile('d', { sessionOnly: true }, identity);
    setManifestSessionOnly(null);
    expect(isSessionOnly()).toBe(true);
    c();
    expect(isSessionOnly()).toBe(false);
    holdProfileSessionOnly()();
    expect(isSessionOnly()).toBe(false);
  });

  it('runs every load like ?fresh=1 while it holds, and not otherwise', () => {
    expect(isFreshLoad()).toBe(false);
    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(isFreshLoad()).toBe(true);
    setManifestSessionOnly(null);
    expect(isFreshLoad()).toBe(false);
  });
});

describe('boot: the manifest decides before the first restore or draft decision', () => {
  let store: ProjectStore;
  beforeEach(() => { resetProjectStore(); store = new ProjectStore(); });
  afterEach(async () => { await store.closeProject(); });

  it('stands after resolveActiveProject with prefilled stores and competing URL parameters, and touches nothing', async () => {
    seedForeign();
    const before = snapshotLocal();
    history.replaceState(null, '', `${location.pathname}?fresh=0&noresume=0&scene=builtin:foreign&doc=doc_foreign&model=https://foreign.test/last.glb`);
    expect(isSessionOnly()).toBe(false);
    const resolved = await store.resolveActiveProject({
      workspaceDefault: false, bundledBackend: bundledPublishing(manifestOf({ sessionOnly: true })),
    });
    expect(resolved.project?.id).toBe(PROJECT_ID);
    expect(isSessionOnly()).toBe(true);
    expect(isFreshLoad()).toBe(true);
    // Not read, not offered ...
    expect(readLocalStorage('rv-scenes/active')).toBeNull();
    expect(readLocalStorage('rv-webviewer-last-model')).toBeNull();
    expect(readLocalStorage('rv-project/last')).toBeNull();
    expect(listLocalStorageKeys().filter(isSessionBlockedKey)).toEqual([]);
    // ... and byte-identical afterwards.
    expect(snapshotLocal()).toEqual(before);
  });

  it('keeps the unknown members of app in the manifest it hands out', async () => {
    const resolved = await store.resolveActiveProject({
      workspaceDefault: false, bundledBackend: bundledPublishing(manifestOf({ sessionOnly: true, future: { keep: 'me' } })),
    });
    expect((resolved.project as { app?: unknown } | null)?.app).toEqual({ sessionOnly: true, future: { keep: 'me' } });
  });

  it('without the field (or with a falsy one) nothing is session-only and storage behaves as before', async () => {
    for (const app of [undefined, {}, { sessionOnly: false }]) {
      globalThis.localStorage.clear();
      const fresh = new ProjectStore();
      await fresh.resolveActiveProject({ workspaceDefault: false, bundledBackend: bundledPublishing(manifestOf(app)) });
      expect(isSessionOnly()).toBe(false);
      expect(isFreshLoad()).toBe(false);
      expect(writeLocalStorage('rv-project/last', 'x')).toBe(true);
      expect(readLocalStorage('rv-project/last')).toBe('x');
      removeLocalStorage('rv-project/last');
      expect(readLocalStorage('rv-project/last')).toBeNull();
      await fresh.closeProject();
    }
  });

  it('legacy scn_ rows stay untouched: the scene migration does not run for a session-only manifest', async () => {
    clearAllScenes();
    __resetWorkspaceMigrationForTests();
    writeScene({
      id: 'scn_legacy', name: 'Legacy', createdAt: '2026-01-01T00:00:00.000Z', modifiedAt: '2026-01-02T00:00:00.000Z',
      schemaVersion: RV_SCENE_SCHEMA_VERSION, base: { kind: 'empty' }, edits: { ops: [], settings: { catalogUrls: [], gridSizeMm: 100 } },
    });
    const dump = (): string => JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)]));
    const before = dump();
    expect(listMetas().length).toBe(1);
    await store.resolveActiveProject({ bundledBackend: bundledPublishing(manifestOf({ sessionOnly: true })) });
    expect(isSessionOnly()).toBe(true);
    expect(isScenesMigrationDone()).toBe(false);
    expect(dump()).toBe(before);
    await store.closeProject();
    // Control: without the field the very same profile IS migrated (the test would prove nothing otherwise).
    const control = new ProjectStore();
    await control.resolveActiveProject({ bundledBackend: bundledPublishing(manifestOf()) });
    expect(isScenesMigrationDone()).toBe(true);
    await control.closeProject();
    clearAllScenes();
    __resetWorkspaceMigrationForTests();
  });

  it('the policy ends with the project, after its last (refused) cleanup', async () => {
    seedForeign();
    await store.resolveActiveProject({ workspaceDefault: false, bundledBackend: bundledPublishing(manifestOf({ sessionOnly: true })) });
    expect(isSessionOnly()).toBe(true);
    const before = snapshotLocal();
    await store.closeProject();
    expect(snapshotLocal()).toEqual(before);
    expect(isSessionOnly()).toBe(false);
  });
});

describe('localStorage families: no write, no delete, no read of foreign data', () => {
  it('refuses the document and project families, leaves settings alone, and foreign values stay identical', () => {
    seedForeign();
    const before = snapshotLocal();
    setManifestSessionOnly({ app: { sessionOnly: true } });
    for (const key of Object.keys(FOREIGN_KEYS)) {
      expect(writeLocalStorage(key, 'overwritten'), key).toBe(false);
      removeLocalStorage(key);
      expect(readLocalStorage(key), key).toBeNull();
    }
    expect(writeLocalStorage('rv-scenes/draft/builtin:new', 'x')).toBe(false);
    expect(globalThis.localStorage.getItem('rv-scenes/draft/builtin:new')).toBeNull();
    expect(snapshotLocal()).toEqual(before);
    // An interface preference is not "work".
    expect(writeLocalStorage('rv-test-ui-preference', '1')).toBe(true);
    expect(readLocalStorage('rv-test-ui-preference')).toBe('1');
    globalThis.localStorage.removeItem('rv-test-ui-preference');
  });

  it('resume, recents and the last project record nothing and offer nothing', () => {
    seedForeign();
    const before = snapshotLocal();
    setManifestSessionOnly({ app: { sessionOnly: true } });
    rememberSession('prj_foreign', 'doc_new', 'editor');
    expect(readRememberedSession('prj_foreign')).toBeNull();
    recordRecentForOpen({
      projectId: PROJECT_ID, backend: 'bundled', documentId: 'doc_start', documentName: 'Start', documentPath: 'scenes/Start.glb',
      projectName: 'Session only', activeMode: 'editor',
    });
    expect(readRecents()).toEqual([]);
    clearRecents();
    expect(writeLocalStorage(LS_KEY_LAST_PROJECT, '{}')).toBe(false);
    expect(snapshotLocal()).toEqual(before);
  });
});

describe('IndexedDB drafts: nothing written, deleted, listed or offered', () => {
  it('leaves a foreign draft and shelf record untouched through every route', async () => {
    const foreign = draftInput('doc_foreign');
    await saveDocumentDraft(foreign);
    await shelveDocumentDraft(draftInput('doc_shelved'));
    await saveDocumentDraft(draftInput('doc_second'));
    const framesBefore = JSON.stringify((await listAllDocumentDrafts()).map(d => [d.key, d.ops.length]));
    const shelfBefore = (await listShelvedDocumentDrafts()).map(d => d.shell.id);
    expect(shelfBefore).toEqual(['doc_shelved']);

    setManifestSessionOnly({ app: { sessionOnly: true } });
    await saveDocumentDraft({ ...draftInput('doc_foreign'), ops: [] });
    await saveDocumentDraft(draftInput('doc_new'));
    await clearDocumentDraft(foreign.frame);
    await clearDocumentDraftsForProject(PROJECT_ID);
    await shelveDocumentDraft(draftInput('doc_second'));
    await discardShelvedDocumentDraft('doc_shelved');
    await clearDocumentDraftFramesStrict([foreign.frame]);
    expect(await loadDocumentDraft(foreign.frame)).toBeNull(); // not loaded
    expect(await listAllDocumentDrafts()).toEqual([]); // not listed or offered
    expect(await listShelvedDocumentDrafts()).toEqual([]);
    expect(await unshelveDocumentDraft('doc_shelved')).toBeNull();

    setManifestSessionOnly(null);
    expect(JSON.stringify((await listAllDocumentDrafts()).map(d => [d.key, d.ops.length]))).toBe(framesBefore);
    expect((await listShelvedDocumentDrafts()).map(d => d.shell.id)).toEqual(shelfBefore);
    expect(await loadDocumentDraft(rootFrame(PROJECT_ID, 'doc_new'))).toBeNull();
  });

  it('the autosave class arms no timer, writes nothing on a flush and stays quiet for the unload guard', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    const autosave = new RvDraftAutosave({
      frame: rootFrame(PROJECT_ID, 'doc_edit'),
      shell: () => draftInput('doc_edit').shell,
      delayMs: 5,
    });
    const doc = { dirty: true, draftOps: draftInput('doc_edit').ops } as never;
    autosave.onChanged(doc);
    expect(autosave.hasPendingWrite).toBe(false);
    await autosave.writeNow(doc);
    await autosave.flush();
    await autosave.settled();
    await new Promise(resolve => setTimeout(resolve, 30)); // a delayed write would have landed by now
    setManifestSessionOnly(null);
    expect(await loadDocumentDraft(rootFrame(PROJECT_ID, 'doc_edit'))).toBeNull();
    expect(await listAllDocumentDrafts()).toEqual([]);
  });

  it('without the field the same calls write and delete as before', async () => {
    await saveDocumentDraft(draftInput('doc_normal'));
    expect(await loadDocumentDraft(rootFrame(PROJECT_ID, 'doc_normal'))).not.toBeNull();
    await clearDocumentDraft(rootFrame(PROJECT_ID, 'doc_normal'));
    expect(await loadDocumentDraft(rootFrame(PROJECT_ID, 'doc_normal'))).toBeNull();
  });
});

describe('blob and scene body stores', () => {
  it('writes and deletes no OPFS blob and no scene pointer, and offers no foreign body', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
    const sha = await sha256OfBlob(blob);
    await putBlob(sha, blob);
    const body = new Uint8Array([9, 9, 9]);
    const revision = await writeSceneGlb('draft/doc_foreign', body);
    const blobsBefore = await listBlobs();
    const pointerBefore = globalThis.localStorage.getItem('rv-scene-glb/draft/doc_foreign');

    setManifestSessionOnly({ app: { sessionOnly: true } });
    const other = new Blob([new Uint8Array([7, 7])]);
    await putBlob(await sha256OfBlob(other), other);
    expect(await getBlob(sha)).toBeNull(); // foreign blob not offered
    const returned = await writeSceneGlb('draft/doc_new', new Uint8Array([5]));
    expect(returned).toMatch(/^[0-9a-f]{64}$/);
    await deleteSceneGlb('draft/doc_foreign');
    await clearAllBlobs();
    expect(readSceneGlbPointer('draft/doc_foreign')).toBeNull();
    expect(await readSceneGlb('draft/doc_foreign')).toBeNull();
    expect(listSceneGlbIds()).toEqual([]);

    setManifestSessionOnly(null);
    expect(await listBlobs()).toEqual(blobsBefore);
    expect(globalThis.localStorage.getItem('rv-scene-glb/draft/doc_foreign')).toBe(pointerBefore);
    expect(readSceneGlbPointer('draft/doc_foreign')?.sha).toBe(revision);
    expect(readSceneGlbPointer('draft/doc_new')).toBeNull();
  });

  it('keeps the FMU draft package in memory only', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(await putDraftFmuPackage('e'.repeat(64), new Uint8Array([1]))).toBe(false);
  });
});

describe('CAD import and replay without a persistent cache', () => {
  it('replays from this page\'s memory, never touches OPFS or the Cache API', async () => {
    const sha = 'c'.repeat(64);
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const blobsBefore = await listBlobs();
    const cachesBefore = typeof caches === 'undefined' ? [] : await caches.keys();

    setManifestSessionOnly({ app: { sessionOnly: true } });
    expect(await putCadGlb(sha, 'standard', bytes, 'browser')).toBe('session');
    expect(await hasCadGlb(sha, 'standard', 'browser')).toBe(true);
    expect(new Uint8Array((await getCadGlb(sha, 'standard', 'browser'))!)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await getCadGlb(sha, 'high', 'browser')).toBeNull(); // another key is a miss, as with the cache
    putSessionBytes('x', new Uint8Array([4]).buffer);
    expect(getSessionBytes('x')).not.toBeNull();

    setManifestSessionOnly(null);
    expect(await listBlobs()).toEqual(blobsBefore);
    expect(typeof caches === 'undefined' ? [] : await caches.keys()).toEqual(cachesBefore);
    expect(await getCadGlb(sha, 'standard', 'browser')).toBeNull(); // nothing was persisted
  });
});

describe('imports write into no project', () => {
  it('keeps an import as a blob entry of this page, writes nothing and warns about nothing', async () => {
    const writeDocument = vi.fn(async () => undefined);
    const store = getProjectStore();
    vi.spyOn(store, 'getBackend').mockReturnValue({ writable: true, writeDocument } as never);
    vi.spyOn(store, 'getProject').mockReturnValue({ id: PROJECT_ID, name: 'x', documents: [] } as never);
    setManifestSessionOnly({ app: { sessionOnly: true } });
    const outcome = await persistImportedGlb('part.glb', new Uint8Array([1, 2, 3]).buffer);
    expect(outcome.persisted).toBe(false);
    expect(outcome.warning).toBeUndefined();
    expect(outcome.entry.glbUrl).toMatch(/^blob:/);
    expect(writeDocument).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('remembered folder and file grants, banners', () => {
  it('remembers and offers no folder handle', async () => {
    setManifestSessionOnly({ app: { sessionOnly: true } });
    await putHandle({ kind: 'directory', name: 'x' } as unknown as FileSystemDirectoryHandle, 'rv-test-session-only-handle');
    expect(await getHandle('rv-test-session-only-handle')).toBeNull();
    setManifestSessionOnly(null);
    expect(await getHandle('rv-test-session-only-handle')).toBeNull(); // it was never stored
  });

  it('shows no draft, stale, autosave or persist banner', () => {
    const seen: string[] = [];
    const off = onSceneSyncNotice(notice => { seen.push(notice.kind); });
    setManifestSessionOnly({ app: { sessionOnly: true } });
    reportAutosaveError('draft/doc_x', 'quota');
    reportStaleDraft('doc_x', 'X');
    reportDraftRestored('doc_x', 'X');
    expect(seen).toEqual([]);
    setManifestSessionOnly(null);
    reportDraftRestored('doc_x', 'X');
    expect(seen).toEqual(['draft-restored']);
    off();
  });
});

describe('the unload guard (beforeunload) asks: does the state differ from the loaded or downloaded one?', () => {
  /** A tiny document with the structural dirty rule of RvDocument: the log compared with the clean ids. */
  function fakeDocument() {
    const log: string[] = [];
    let clean: string[] = [];
    attachSessionDirtyProbe(() => log.join() !== clean.join(), () => { clean = [...log]; });
    return { edit: (id: string) => { log.push(id); }, undo: () => { log.pop(); } };
  }
  const sceneStore = (): SceneStoreLike => ({
    setSceneHydrator: () => {}, getSnapshot: () => ({ dirty: false, draft: null }), hasUnpersistedWork: () => false,
  } as SceneStoreLike);

  let project: ProjectStore;
  beforeEach(() => {
    resetProjectStore();
    project = new ProjectStore();
    project.attachToSceneStore(sceneStore());
    setManifestSessionOnly({ app: { sessionOnly: true } });
  });

  it('is quiet when clean, warns after an edit, and is quiet again after undo back to the clean point', () => {
    const doc = fakeDocument();
    expect(project.hasUnpersistedWork()).toBe(false);
    doc.edit('a');
    expect(project.hasUnpersistedWork()).toBe(true);
    doc.undo();
    expect(project.hasUnpersistedWork()).toBe(false);
  });

  it('is quiet after a successful download until the next change; undo then warns, redo back to it does not', () => {
    const doc = fakeDocument();
    doc.edit('a'); doc.edit('b');
    expect(project.hasUnpersistedWork()).toBe(true);
    markSessionClean();
    expect(project.hasUnpersistedWork()).toBe(false);
    doc.edit('c');
    expect(project.hasUnpersistedWork()).toBe(true);
    doc.undo();
    expect(project.hasUnpersistedWork()).toBe(false); // back on the downloaded state
    doc.undo();
    expect(project.hasUnpersistedWork()).toBe(true); // before it: differs from the downloaded state
  });

  it('keeps warning after a failed download, and drops the warning with a reset', () => {
    const doc = fakeDocument();
    doc.edit('a');
    markSessionDirty(); // the download failed: the caller did not mark clean
    expect(project.hasUnpersistedWork()).toBe(true);
    markSessionDirty();
    noteSessionDocumentReplaced(); // reset / load: a different working state, the document layer starts at zero
    expect(sessionHasUnsavedWork()).toBe(true); // this fake document still carries its edit ...
    doc.undo();
    expect(project.hasUnpersistedWork()).toBe(false); // ... and none is left once the state is the loaded one
  });

  it('never reports a pending write, which cannot exist', () => {
    expect(project.hasUnpersistedWork()).toBe(false);
  });

  it('the standard product keeps its own answer (no session-only: pending writes decide, not the probe)', () => {
    setManifestSessionOnly(null);
    const doc = fakeDocument();
    doc.edit('a');
    expect(project.hasUnpersistedWork()).toBe(false);
  });
});
