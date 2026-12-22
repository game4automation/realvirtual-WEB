// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, vi } from 'vitest';
import { Group } from 'three';
import { bootRealLoaderViewer, innerDataUrl, makeInner, referenceNode, type Booted } from './nested-placement-fixture';
import { installFakeDocumentProject, type FakeDocumentProject } from './fake-document-project';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { initSceneStore } from '../../src/core/hmi/scene/scene-store-singleton';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { VariantsPlugin } from '../../src/plugins/variants';
import { register as registerEditor } from '@rv-private/features/asset-editor.register';
import type { AssetEditorPlugin } from '@rv-private/plugins/asset-editor';
import { takePendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { clearLastEditedAsset } from '@rv-private/plugins/asset-editor/last-edited-asset-store';
import { _clearSelectionAssetResolvers } from '@rv-private/plugins/asset-editor/shared/selection-asset-resolver';
import { whenEditorLifecycleSettled } from '../../src/core/editor/rv-editor-lifecycle';
import { getActiveAssetContext, setOpenDocumentBase, documentBase } from '../../src/core/editor/active-asset-store';
import { clearAllScenes, setDraftScope } from '../../src/core/hmi/scene/rv-scene-storage';
import { __clearDraftStoresForTests, sharedDocumentFrame, RvDraftAutosave, listAllDocumentDrafts } from '../../src/core/ops/rv-document-drafts';
import { clearAllBlobs } from '../../src/core/storage/rv-opfs-blobs';
import { clearAllDocumentAliases } from '../../src/core/project/rv-doc-alias';
import { resetProjectStore } from '../../src/core/project/project-store';
import { clearSceneMutationListeners } from '../../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../../src/core/hmi/scene/rv-scene-live-sync';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import { _resetSceneTransition } from '../../src/core/hmi/scene-transition-store';
import { resetProjectsDashboardForTests } from '../../src/core/hmi/projects/projects-dashboard-store';
import { clearReceiverRestrictions } from '../../src/core/share/rv-receiver-restrictions';
import { ensureSessionOverlayCommandsRegistered } from '../../src/core/hmi/session-overlay-commands';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { stableDocumentIdOfPath } from '../../src/core/editor/rv-asset-draft-storage';
import { docPathOf } from '../../src/core/project/backends/project-backend';
import { registerLocalInputUrl } from '../../src/core/engine/rv-script-trust';

export const SCENE_ID = 'doc_2650_scene';
export const OTHER_ID = 'doc_2650_other';
export const LIBRARY_ID = stableDocumentIdOfPath('library/Cell2650.glb');
export const PLACEMENT_ID = 'nid-2650-cell';

export interface BindWorld {
  booted: Booted;
  viewer: Booted['h']['viewer'];
  store: SceneStore;
  project: FakeDocumentProject;
  planner: LayoutPlannerPlugin;
  variants: VariantsPlugin;
  editor(): AssetEditorPlugin;
}

/** Hooks are opt-in so importing the helper never boots a second world. */
export function bindFixture(configureRoot?: (root: Group) => void) {
  let world: BindWorld | undefined;
  let previous: SceneStore | null;
  let url: string;
  let title: string;
  const releaseUrls = new Set<() => void>();
  beforeEach(async () => {
    previous = getSceneStore(); url = location.href; title = document.title;
    // The ref's public setter predates nullable teardown; restore the actual slot.
    setSceneStore(null as unknown as SceneStore);
    localStorage.clear(); clearAllScenes(); clearAllDocumentAliases();
    clearSceneMutationListeners(); clearSceneSyncNotices(); clearAllProblems();
    resetProjectsDashboardForTests();
    clearReceiverRestrictions(); _clearSelectionAssetResolvers();
    setOpenDocumentBase(null); takePendingAssetOpen(); clearLastEditedAsset();
    setDraftScope(null); resetProjectStore();
    await __clearDraftStoresForTests(); await clearAllBlobs();
  });
  afterEach(async () => {
    vi.restoreAllMocks(); clearReceiverRestrictions();
    if (world) {
      world.viewer.modes.unlock();
      world.viewer.modes.setMode('hmi');
      await settleEditor(world);
      world.store.dispose(); world.project.restore(); world.booted.h.dispose();
    }
    for (const release of releaseUrls) release();
    world = undefined;
    _resetSceneTransition();
    setSceneStore(previous as SceneStore); setOpenDocumentBase(null);
    takePendingAssetOpen(); clearLastEditedAsset(); _clearSelectionAssetResolvers();
    resetProjectStore(); localStorage.clear();
    window.history.replaceState(window.history.state, '', url);
    document.title = title; resetProjectsDashboardForTests();
    await __clearDraftStoresForTests(); await clearAllBlobs();
  });
  return async (): Promise<BindWorld> => {
    const root = new Group(); root.name = 'Layout2650';
    root.add(referenceNode('Cell', PLACEMENT_ID, await innerDataUrl(), true, [2, 0, 0], 'cat:cell'));
    configureRoot?.(root);
    const other = root.clone(true); other.name = 'Other2650';
    const booted = await bootRealLoaderViewer();
    const viewer = booted.h.viewer;
    viewer.modes.register({ id: 'hmi', label: 'HMI' });
    viewer.modes.register({ id: 'planner', label: 'Planner' });
    viewer.modes.register({ id: 'des', label: 'DES' });
    const planner = new LayoutPlannerPlugin(); viewer.use(planner);
    const variants = new VariantsPlugin(); viewer.use(variants);
    const project = installFakeDocumentProject({ id: 'prj_2650', documents: [
      { id: SCENE_ID, path: 'Layout2650.glb', name: 'Layout2650' },
      { id: OTHER_ID, path: 'Other2650.glb', name: 'Other2650' },
      { id: LIBRARY_ID, path: 'library/Cell2650.glb', name: 'Cell2650' },
    ], files: { 'Layout2650.glb': new Uint8Array(await objectToGlb(root)),
      'Other2650.glb': new Uint8Array(await objectToGlb(other)),
      'library/Cell2650.glb': new Uint8Array(await objectToGlb(makeInner())) } });
    // The editor reads URLs, whereas SceneStore can read bytes. The generic
    // save-only fixture deliberately has no URL reader; provide the browser
    // backend's owned local-input URL semantics for these real editor opens.
    vi.spyOn(project.backend, 'readDocumentUrl').mockImplementation(async ref => {
      const bytes = project.files.get(docPathOf(ref));
      if (!bytes) return null;
      const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'model/gltf-binary' }));
      const unmark = registerLocalInputUrl(url);
      const release = () => {
        unmark(); URL.revokeObjectURL(url); releaseUrls.delete(release);
      };
      releaseUrls.add(release);
      return { url, release };
    });
    const store = initSceneStore(viewer);
    world = { booted, viewer, store, project, planner, variants,
      editor: () => viewer.getPlugin('asset-editor') as AssetEditorPlugin };
    ensureSessionOverlayCommandsRegistered();
    await registerEditor(viewer);
    await store.openDocument(SCENE_ID, { updateUrl: false });
    await viewer.whenSceneReady();
    await viewer.modes.setModeAsync('hmi');
    expect(store.documentIdentity()).not.toBeNull();
    expect(store.isTransient()).toBe(false);
    return world;
  };
}

/** An abort may append a deactivate after the activation tail we first read. */
export async function settleEditor(w: Pick<BindWorld, 'viewer'>): Promise<void> {
  for (;;) {
    const tail = whenEditorLifecycleSettled();
    await tail;
    for (let i = 0; i < 8; i++) await Promise.resolve();
    if (tail === whenEditorLifecycleSettled()) break;
  }
  await w.viewer.whenSceneReady();
}

export async function enterEditor(w: BindWorld) {
  expect(await w.viewer.modes.setModeAsync('editor')).toBe(true);
  await settleEditor(w);
  const ctx = getActiveAssetContext();
  expect(ctx, 'production activation published its document').not.toBeNull();
  return ctx!.doc;
}

export function readOnly(w: BindWorld, value: boolean | undefined): void {
  Object.defineProperty(w.project.backend, 'writable', { configurable: true, value });
}

export function sceneState(w: BindWorld) {
  return { document: w.store.document, identity: w.store.documentIdentity(),
    root: w.viewer.currentModelRoot, log: w.store.document.ops,
    ops: structuredClone([...w.store.document.ops]),
    frame: sharedDocumentFrame(w.store.documentIdentity()),
    frames: w.viewer.lastLoadResult?.composition?.frames };
}

export function expectSceneKept(w: BindWorld, before: ReturnType<typeof sceneState>): void {
  expect(w.store.document).toBe(before.document);
  expect(w.store.documentIdentity()).toEqual(before.identity);
  expect(w.viewer.currentModelRoot).toBe(before.root);
  expect(w.store.document.ops).toBe(before.log);
  expect([...w.store.document.ops]).toEqual(before.ops);
  expect(sharedDocumentFrame(w.store.documentIdentity())).toEqual(before.frame);
  expect(w.viewer.lastLoadResult?.composition?.frames).toBe(before.frames);
}

export async function editScene(w: BindWorld, value = 450): Promise<void> {
  // Use traversal rather than a guessed path: placement composition owns it.
  let path: string | null = null;
  w.viewer.currentModelRoot!.traverse(n => { if (n.name === 'Slide') path = w.viewer.registry!.getPathForNode(n); });
  expect(path).toBeTruthy();
  await w.store.applyOp({ id: `op2650-${value}`, ts: Date.now(), schemaV: 1, kind: 'setField',
    nodePath: path!, componentType: 'Drive', fieldName: 'TargetSpeed', value, prev: 200 });
}

/** A real existing shared frame from the slot-addressed form of this document.
 * Path-addressed opens still have to preserve these older projection records.
 * Claim it through the production bound writer, so it is not a foreign crash.
 */
export async function seedSharedFrame(w: BindWorld) {
  const frame = sharedDocumentFrame(documentBase(SCENE_ID, 'Layout2650'))!;
  const writer = new RvDraftAutosave({ frame, boundDoc: () => w.store.document,
    shell: () => ({ id: SCENE_ID, name: 'Layout2650', base: w.store.documentIdentity()!, createdAt: 1 }) });
  try { await writer.writeNow(w.store.document); } finally { writer.dispose(); }
  const records = await listAllDocumentDrafts();
  expect(records.some(record => record.frame.rootDocumentId === frame.rootDocumentId)).toBe(true);
  return records;
}

/** A previous editor session's real frame record, never claimed by the living
 * scene writer. An own crash draft must remain recoverable, unlike a live frame.
 * Both fixture documents have the same authored nodes, so the real scene ops
 * also replay against the foreign document's bytes.
 */
export async function seedRecoverableBindDraft(w: BindWorld, kind: 'own' | 'foreign') {
  const { saveDocumentDraft, loadDocumentDraft, isLiveSessionDraft } = await import('../../src/core/ops/rv-document-drafts');
  const base = kind === 'own' ? w.store.documentIdentity()! : documentBase(OTHER_ID, 'Other2650', 'Other2650.glb', w.project.project().id);
  const frame = { projectId: w.project.project().id, rootDocumentId: `crash-2640-${kind}`, occurrence: '' };
  expect(w.store.document.ops.length, 'seed from actual scene edits').toBeGreaterThan(0);
  await saveDocumentDraft({ frame,
    shell: { id: frame.rootDocumentId, name: kind === 'own' ? 'Layout2650' : 'Other2650', base, createdAt: 1 },
    ops: structuredClone([...w.store.document.ops]), savedAt: Date.now(),
  });
  const record = await loadDocumentDraft(frame);
  expect(record, 'real IndexedDB frame is recoverable').not.toBeNull();
  expect(isLiveSessionDraft(record!, w.store.livingDocument())).toBe(false);
  return record!;
}

/** Route an actual ?doc= link through the same resolver and boot callback as
 * boot-start-model, without mounting the app shell or changing workspace mode.
 * Run before starting the autosave under observation: routing is a scene open.
 */
export async function openBindSceneFromDeepLink(w: BindWorld) {
  const [{ openDocumentLink }, { openDeepLinkDocument }, { createAppLibraryProjectLoader }, { getProjectStore }] = await Promise.all([
    import('../../src/core/project/rv-project-link'), import('../../src/boot/boot-document-link'),
    import('../../src/core/library/library-project-backends'), import('../../src/core/project/project-store'),
  ]);
  const url = new URL(location.href);
  url.search = new URLSearchParams({ project: w.project.project().id, doc: SCENE_ID, mode: 'editor' }).toString();
  window.history.replaceState(window.history.state, '', url);
  // The fixture has no library dependencies. This is a real loader with the
  // production backend factory; it never replaces the app's singleton.
  const libraryProjectLoader = createAppLibraryProjectLoader();
  const ctx = { viewer: w.viewer, sceneStore: w.store, resumeBootMode: null as string | null, libraryProjectLoader };
  try {
    await openDocumentLink(url.searchParams.get('doc')!, {
      search: url.search, store: getProjectStore(),
      openDocument: (id, project) => openDeepLinkDocument(ctx, id, project),
    });
    await w.viewer.whenSceneReady();
    expect(w.store.documentOpenIntent()).toBe('explicit');
    expect(w.store.openDocumentId).toBe(SCENE_ID);
  } finally { libraryProjectLoader.dispose(); }
}

export async function run(w: BindWorld, id: string, args: unknown = {}) {
  const result = await commandRegistry.execute(id, args, { origin: 'ui', viewer: w.viewer });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return (result as { ok: true; value: unknown }).value;
}

/** Control only the 2s draft debounce; paints, workers and IDB remain real.
 * Record real production callbacks, handles, cancellations and original deadlines.
 */
export function autosaveClock(w: BindWorld) {
  let now = Date.now(), next = -265000;
  const pending = new Map<number, { deadline: number; fire(): void }>();
  const fired: number[] = [], cancelled: number[] = [];
  const nativeSet = window.setTimeout.bind(window), nativeClear = window.clearTimeout.bind(window);
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== 2000 || typeof fn !== 'function') return nativeSet(fn, delay, ...args);
    const handle = next--;
    pending.set(handle, { deadline: now + delay, fire: () => { fired.push(handle); fn(...args); } });
    return handle;
  }) as typeof window.setTimeout);
  vi.spyOn(window, 'clearTimeout').mockImplementation(handle => {
    if (typeof handle === 'number' && pending.has(handle)) { cancelled.push(handle); pending.delete(handle); }
    else nativeClear(handle);
  });
  return { pending, fired, cancelled, get now() { return now; },
    handle: () => (w.store as unknown as { _draftAutosaveTimer: number | null })._draftAutosaveTimer,
    async advanceTo(time: number) {
      now = time;
      for (const [handle, task] of [...pending]) if (task.deadline <= now) { pending.delete(handle); task.fire(); }
      await (w.store as unknown as { _autosaveInFlight: Promise<void> | null })._autosaveInFlight;
    },
  };
}
