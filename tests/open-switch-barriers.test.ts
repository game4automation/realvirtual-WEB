// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Plans 2718 and 2719: deterministic installation and editor handoff barriers.
 * Scenario setup and liveness checks run in beforeEach. The real browser
 * viewer is used for B5, D7 and the scene-idle continuation; other cases use
 * isolated store/host seams like
 * stability-open-switch-b1.test.ts and project-switch-unload.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  bodies: new Map<string, Uint8Array>(),
  pendingAssets: [] as Array<{ documentId?: string }>,
}));

// Browser ESM namespaces are sealed; wrap the real exports in hoisted factories.
vi.mock('../src/core/hmi/projects/projects-dashboard-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/projects/projects-dashboard-store')>();
  return { ...actual, openProjectsDashboard: vi.fn(actual.openProjectsDashboard) };
});
vi.mock('../src/core/hmi/rv-settings-bundle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-settings-bundle')>();
  return { ...actual, applySettingsBundle: vi.fn(actual.applySettingsBundle) };
});
vi.mock('../src/core/hmi/info-overlay-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/info-overlay-store')>();
  return { ...actual, hideInfoOverlay: vi.fn(actual.hideInfoOverlay) };
});

vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => {
  const open = await import('../src/core/hmi/scene/scene-store-open-lifecycle');
  return {
    ...open,
    resolveSceneOpen: vi.fn(open.resolveSceneOpen),
    readSceneGlbBody: vi.fn(async (slot: string) => {
      const glb = h.bodies.get(slot);
      return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
    }),
    writeSceneGlbBody: vi.fn(async () => ({ revision: 'rev1', target: 'opfs' as const })),
    dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
    sceneGlbBodyRevision: vi.fn(async () => null),
  };
});
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  bakeIntoGlb: vi.fn(async () => ({
    glb: new Uint8Array([0x67, 0x6c, 0x54, 0x46, 1, 2, 3, 4]),
    warnings: [], writtenReferences: [],
  })),
  makeRegistryBakeResolver: vi.fn(() => ({})),
  bakeRequiresFullPath: vi.fn(() => false),
}));
vi.mock('../src/core/hmi/scene/rv-scene-executors', () => ({
  applyForward: vi.fn(async () => undefined),
  applyInverse: vi.fn(async () => undefined),
  writeUserDataField: vi.fn(), deleteUserDataField: vi.fn(),
  reapplySchemaForComponent: vi.fn(),
}));
// Keep the real peek/take exports for scene-bind-admission, as in the
// dashboard-open-into-editor tests. Only observe pending-asset publication.
vi.mock('@rv-private/plugins/asset-editor/shared/pending-open-store', async (original) => ({
  ...await original<Record<string, unknown>>(),
  setPendingAssetOpen: (base: { documentId?: string }) => {
    h.pendingAssets.push(base);
    return base;
  },
}));

import * as settings from '../src/core/hmi/rv-settings-bundle';
import * as overlay from '../src/core/hmi/info-overlay-store';
import * as sceneGlbIo from '../src/core/hmi/scene/rv-scene-glb-io';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { LoadAbortedError } from '../src/core/engine/rv-scene-loader';
import { runDocumentOpen, documentOpenContext, currentOpenIntent, assertOwns, owns, OpenSupersededError, type DocumentOpenContext } from '../src/core/engine/rv-document-open';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import type { RvDocumentEntry } from '../src/core/project/rv-project-types';
import { clearAllScenes, setDraftScope, getDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { getOpenDocumentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { getProjectStore, ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { browserManifestKey } from '../src/core/project/backends/browser-backend';
import { WORKSPACE_DEFAULT_PROJECT_ID } from '../src/core/project/rv-workspace-default';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { openProjectById } from '../src/core/hmi/projects/open-project-by-id';
import { openProjectDocument, type OpenDocumentDeps } from '../src/core/hmi/projects/open-recent-entry';
import { switchProjectThenUnload } from '../src/core/hmi/projects/unload-after-project-switch';
import { pickAndAddFolder } from '../src/core/hmi/projects/dashboard-open-chain';
import {
  openDocumentAsWorkingScene, type WorkingSceneOpenModes,
} from '../src/core/hmi/projects/ProjectsDashboardHost';
import type { TieredDocumentEntry } from '../src/core/project/rv-project-tiers';
import { withOpenIntentMode } from '../src/core/project/rv-project-recents-store';
import * as problems from '../src/core/hmi/problems-store';
import * as instructions from '../src/core/hmi/instruction-store';
import * as dashboard from '../src/core/hmi/projects/projects-dashboard-store';
import { fakeGlb, installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { isSelfContainedGlb } from '../src/core/project/rv-project-asset-source';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { setupPlanner, internals, GLB_ENTRY, type PlannerHarness } from './_layout-planner-async-harness';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';
import type { Object3D } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { markEditorSceneOpen } from '../src/core/hmi/scene/scene-store-open-owner';

const X = 'prj_barrier_x', Y = 'prj_barrier_y';
const ROWS: RvDocumentEntry[] = ['A', 'B', 'C', 'D'].map(name => ({
  id: `doc_barrier_${name.toLowerCase()}`, name, path: `scenes/${name}.glb`, section: 'scenes',
}));
const [A, B, C, D] = ROWS;
const TIERED: TieredDocumentEntry[] = ROWS.map(row => ({ ...row, tier: 'user' }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const gates: Array<ReturnType<typeof barrier>> = [];
function barrier() {
  const entered = deferred<void>(), held = deferred<void>();
  const gate = {
    entered: entered.promise,
    release: () => held.resolve(undefined),
    async pause() { entered.resolve(undefined); await held.promise; },
  };
  return gate;
}
function gate() {
  const result = barrier();
  gates.push(result);
  return result;
}

// Observe rejections immediately, but do not turn unexpected failures into
// success. The only intentional load rejection is unwrapped explicitly in D7.
const jobs: Promise<unknown>[] = [];
function track<T>(promise: Promise<T>): Promise<T> {
  const intent = currentOpenIntent();
  const observed = promise.catch(error => {
    if (error instanceof LoadAbortedError && intent && !owns(intent)) return undefined as T;
    throw error;
  });
  jobs.push(observed);
  void observed.catch(() => {});
  return observed;
}

/** Only target assertions are inverted. Setup errors stay ordinary failures. */
function target<T>(title: string, arrange: () => Promise<T>, check: (observed: T) => void) {
  describe(title, () => {
    let observed: T;
    beforeEach(async () => { observed = await arrange(); }, 30_000);
    it('implemented target contract', () => check(observed));
  });
}

function makeViewer() {
  const committed: string[] = [];
  const v = {
    availableModels: [], availablePublishedScenes: [],
    currentScene: null as RvScene | null,
    currentModelUrl: null as string | null,
    currentModelRoot: null,
    lastLoadResult: null,
    registry: {
      getGltfNodeNames: () => [], getGltfNodeIndex: () => -1,
      getPathForNode: () => null, getNode: () => null,
    },
    modes: { has: () => true, setMode: () => {}, activeMode: 'hmi' },
    getPlugin: () => undefined,
    loadScene: vi.fn(async (scene: RvScene, _trust?: unknown, opts?: { openContext?: DocumentOpenContext }) => {
      if (opts?.openContext) assertOwns(opts.openContext);
      v.currentScene = scene;
      v.currentModelUrl = scene.base.kind === 'builtin' ? scene.base.url : null;
      committed.push(scene.name);
    }),
    loadEmptyScene: vi.fn(async () => { v.currentScene = null; v.currentModelUrl = null; }),
    committed,
  };
  return v;
}

// TypeScript-private methods are runtime seams, not new product hooks.
interface SceneSeams {
  _documentRowOrAdopt(id: string): Promise<RvDocumentEntry | null>;
  _planDocumentRecovery(scene: RvScene, saved: RvScene | null): Promise<unknown>;
  _loading: boolean;
}
const seams = () => store as unknown as SceneSeams;

let store: SceneStore;
let viewer: ReturnType<typeof makeViewer>;
let real: TestViewerHandle | null;
let projects: FakeDocumentProject[];
let folderStore: ProjectStore | null;
let originalUrl: string;
const plannerHarnesses: PlannerHarness[] = [];

function install(id: string) {
  const project = installFakeDocumentProject({ id, documents: ROWS });
  projects.push(project);
  return project;
}

beforeEach(() => {
  originalUrl = window.location.href;
  // Do not inherit ?fresh or document parameters from another browser test.
  window.history.replaceState(window.history.state, '', window.location.pathname);
  localStorage.clear();
  clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null);
  clearSceneMutationListeners(); setOpenDocumentBase(null); resetProjectStore();
  problems.clearAllProblems(); instructions._resetStoreForTests();
  dashboard.resetProjectsDashboardForTests();
  h.bodies.clear(); h.pendingAssets.length = 0;
  projects = []; real = null; folderStore = null;
  install(X);
  viewer = makeViewer();
  store = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
});

afterEach(async () => {
  // Even an arrangement error must not strand a gate/queue in the next test.
  for (const held of gates.splice(0)) held.release();
  await Promise.allSettled(jobs.splice(0));
  for (const harness of plannerHarnesses.splice(0)) harness.plugin.dispose();
  store.dispose(); real?.dispose();
  if (folderStore) { folderStore.setDirtyGuard(null); await folderStore.closeProject(); }
  vi.restoreAllMocks();
  for (const project of projects.reverse()) project.restore();
  resetProjectStore(); clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null);
  setOpenDocumentBase(null); clearSceneMutationListeners();
  problems.clearAllProblems(); instructions._resetStoreForTests();
  dashboard.resetProjectsDashboardForTests(); localStorage.clear();
  window.history.replaceState(window.history.state, '', originalUrl);
});

async function realViewer() {
  store.dispose();
  real = await createTestViewer('webgl', { desRunner: false });
  store = new SceneStore(real.viewer);
  return real.viewer;
}

/** Use real completion machinery so document-opened assertions are not inert. */
function openTrackedDocument(v: TestViewerHandle['viewer'], id: string) {
  return runDocumentOpen({
    begin: () => v.beginDocumentOpen(), current: () => v.documentOpenId,
    load: openContext => store.openDocument(id, { openContext }),
    complete: openId => v.markDocumentOpened(openId),
  });
}

describe('plan-2718 deterministic barriers', () => {
  it.each([false, true])('D15: A keeps loading during the dirty dialog, accept = %s', async accept => {
    const v = await realViewer();
    const loading = gate(), dialog = gate();
    const host = getProjectStore();
    const resolve = host.resolveAssetSource.bind(host);
    vi.spyOn(host, 'resolveAssetSource').mockImplementation(async path => {
      const source = await resolve(path);
      if (path === A.path) await loading.pause();
      return source;
    });
    const opening = track(openTrackedDocument(v, A.id));
    await loading.entered;
    const openId = v.documentOpenId;
    const opened = v.whenDocumentOpened();
    const hide = vi.mocked(overlay.hideInfoOverlay).mockClear();
    const confirmDiscardDirtyScene = vi.fn(async () => { await dialog.pause(); return accept; });
    const deps: OpenDocumentDeps = {
      modes: v.modes, store: host, currentProject: () => ({ id: X, backend: 'browser' }),
      isLinked: () => false, resolveLinkedOpen: async () => ({ kind: 'missing' }),
      isDemoProject: () => false, documents: () => ROWS, confirmDiscardDirtyScene,
      notify: vi.fn(), forget: vi.fn(),
      openDocument: (id, _token, _mode, context) => {
        expect(context).toBeDefined();
        assertOwns(context!);
        return store.openDocument(id, { openContext: context });
      },
    };
    const open = (documentId: string) => openProjectDocument({
      projectId: X, projectName: X, backend: 'browser', documentId,
    }, deps);
    const next = track(open(B.id));
    await dialog.entered;
    expect(v.documentOpenId).toBe(openId);
    expect(store.getSnapshot().busy).toBe(true);
    expect(v.modes.isSwitchLocked).toBe(true);
    expect(await open(C.id)).toBe('busy');
    expect(confirmDiscardDirtyScene).toHaveBeenCalledOnce();
    expect(v.documentOpenId).toBe(openId);
    dialog.release();
    if (accept) {
      await expect(next).resolves.toBe('opened');
      expect(v.documentOpenId).not.toBe(openId);
    } else {
      await expect(next).resolves.toBe('dirty-cancelled');
      expect(v.documentOpenId).toBe(openId);
    }
    expect(v.modes.isSwitchLocked).toBe(false);
    loading.release();
    await opening;
    expect(store.openDocumentId).toBe(accept ? B.id : A.id);
    expect(seams()._loading).toBe(false);
    expect(store.getSnapshot().busy).toBe(false);
    expect(hide).toHaveBeenCalled();
    if (!accept) await expect(opened).resolves.toEqual({ openId });
  });

  async function expectDocumentAToFinish(duringLoad: (host: ProjectStore) => Promise<void>) {
    const v = await realViewer();
    const held = gate();
    const host = getProjectStore();
    const resolve = host.resolveAssetSource.bind(host);
    vi.spyOn(host, 'resolveAssetSource').mockImplementation(async path => {
      const source = await resolve(path);
      if (path === A.path) await held.pause();
      return source;
    });
    const opening = track(openTrackedDocument(v, A.id));
    await held.entered;
    const openId = v.documentOpenId;
    const opened = v.whenDocumentOpened();
    const hide = vi.mocked(overlay.hideInfoOverlay).mockClear();
    expect(store.getSnapshot().busy).toBe(true);
    await duringLoad(host);
    expect(v.documentOpenId).toBe(openId);
    held.release();
    await opening;
    expect(store.openDocumentId).toBe(A.id);
    expect(seams()._loading).toBe(false);
    expect(store.getSnapshot().busy).toBe(false);
    expect(hide).toHaveBeenCalled();
    await expect(opened).resolves.toEqual({ openId });
  }

  it('cancelling the folder picker lets the running document finish and clear its loading UI', async () => {
    await expectDocumentAToFinish(async () => {
      const add = vi.fn();
      await pickAndAddFolder(async () => null, add);
      expect(add).not.toHaveBeenCalled();
    });
  });

  it('openProjectById republishing the current workspace lets A finish and clear its loading UI', async () => {
    install(WORKSPACE_DEFAULT_PROJECT_ID);
    await expectDocumentAToFinish(async host => {
      // A different browser id bypasses the outer identity check but still routes to My Workspace.
      expect(await openProjectById({ projectId: Y, backend: 'browser' }, {
        store: host, currentProject: () => ({ id: WORKSPACE_DEFAULT_PROJECT_ID, backend: 'browser' }),
        isLinked: () => false, resolveLinkedOpen: async () => ({ kind: 'missing' }),
      })).toBe('opened');
      expect(host.getSnapshot().project?.id).toBe(WORKSPACE_DEFAULT_PROJECT_ID);
    });
  });

  it.each([false, true])('openScene with a refused workspace switch, inherited intent superseded = %s', async supersede => {
    await store.openDocument(A.id);
    const id = 'doc_workspace_only';
    localStorage.setItem(browserManifestKey(WORKSPACE_DEFAULT_PROJECT_ID), JSON.stringify({
      schemaVersion: 3, id: WORKSPACE_DEFAULT_PROJECT_ID, name: 'My Workspace', documents: [{ ...B, id }],
    }));
    const host = getProjectStore();
    host.setDirtyDocumentsProbe(() => [{ name: 'A', depth: 0 }]);
    const cancel = vi.fn(() => 'cancel' as const);
    host.setDirtyGuard(cancel);
    const openContext = documentOpenContext(id);
    const switchProject = host.openWorkspaceProject.bind(host);
    vi.spyOn(host, 'openWorkspaceProject').mockImplementationOnce(async opts => {
      const opened = await switchProject(opts);
      if (supersede) documentOpenContext(C.id);
      return opened;
    });
    const opening = store.openScene(id, { openContext });
    if (supersede) {
      await expect(opening).rejects.toBeInstanceOf(OpenSupersededError);
      expect(problems.getProblems()).toEqual([]);
    } else {
      await expect(opening).rejects.toThrow(`Scene ${id} not found`);
      expect(problems.getProblems()).toEqual([expect.objectContaining({ code: 'open-failed' })]);
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(owns(openContext)).toBe(!supersede);
    expect(store.openDocumentId).toBe(A.id);
    expect(host.getProject()?.id).toBe(X);
  });

  target('B5: C resolves in X after a switch to Y', async () => {
    const v = await realViewer();
    const held = gate();
    const resolveLoad = vi.mocked(sceneGlbIo.resolveSceneOpen).mockClear();
    const host = getProjectStore();
    const resolveSource = host.resolveAssetSource.bind(host);
    vi.spyOn(host, 'resolveAssetSource').mockImplementation(async path => {
      const source = await resolveSource(path); // capture X's actual GLB bytes
      if (path === C.path) await held.pause(); // INSIDE real _resolveLoad
      return source;
    });
    const events: string[] = [];
    v.on('model-loaded', () => events.push(`model-loaded:${v.currentScene?.name}`));
    v.on('document-opened', () => events.push(`document-opened:${v.currentScene?.name}`));
    const opening = track(openTrackedDocument(v, C.id));
    await held.entered;
    expect(resolveLoad).toHaveBeenCalledTimes(1);
    const switched = await switchProjectThenUnload(
      host, async () => { install(Y); return true; }, Boolean, store, v,
    );
    expect(switched.result).toBe(true);
    expect(host.getProject()?.id).toBe(Y);
    const afterSwitch = events.length;
    held.release();
    await opening;
    return {
      scene: v.currentScene?.name, rootC: v.currentModelRoot?.getObjectByName(C.name!),
      workspace: store.openDocumentId,
      url: new URL(window.location.href).searchParams.get('doc'),
      events: events.slice(afterSwitch),
    };
  }, observed => {
    // Today C loads after the unload and restores ?doc=C; workspace can be null.
    expect.soft(observed.scene).not.toBe(C.name);
    expect.soft(observed.rootC).toBeUndefined();
    expect.soft(observed.workspace).not.toBe(C.id);
    expect.soft(observed.url).not.toBe(C.id);
    expect.soft(observed.events).not.toContain('model-loaded:C');
    expect.soft(observed.events).not.toContain('document-opened:C');
  });

  for (const order of ['B then A', 'A then B'] as const) {
    target(`B7: row lookup held, release ${order}`, async () => {
      const a = gate(), b = gate();
      const lookup = seams()._documentRowOrAdopt.bind(seams());
      vi.spyOn(seams(), '_documentRowOrAdopt').mockImplementation(async id => {
        const row = await lookup(id);
        if (id === A.id) await a.pause();
        if (id === B.id) await b.pause();
        return row;
      });
      const pa = track(store.openDocument(A.id));
      await a.entered;
      const pb = track(store.openDocument(B.id));
      await b.entered; // B intent exists before either row can install state
      if (order === 'B then A') { b.release(); await pb; a.release(); await pa; }
      else { a.release(); await pa; b.release(); await pb; }
      return {
        document: store.openDocumentId, scene: viewer.currentScene?.name,
        url: new URL(window.location.href).searchParams.get('doc'),
        committed: [...viewer.committed],
      };
    }, observed => {
      expect.soft(observed.document).toBe(B.id);
      expect.soft(observed.scene).toBe(B.name);
      expect.soft(observed.url).toBe(B.id);
      // Even in A-then-B (whose final state already happens to be B today),
      // A must be discarded at its first checkpoint after B was clicked.
      expect.soft(observed.committed).toEqual([B.name]);
    });
  }

  target('recovery continuation cannot replace a completed B scene', async () => {
    const held = gate();
    const recovery = seams()._planDocumentRecovery.bind(seams());
    vi.spyOn(seams(), '_planDocumentRecovery').mockImplementation(async (scene, saved) => {
      const result = await recovery(scene, saved);
      if (scene.name === A.name) await held.pause();
      return result;
    });
    const pa = track(store.openDocument(A.id));
    await held.entered;
    await store.openDocument(B.id);
    held.release(); await pa;
    return { scene: viewer.currentScene?.name, committed: [...viewer.committed] };
  }, observed => {
    // Today workspace B survives but A's continuation installs A's model.
    expect.soft(observed.scene).toBe(B.name);
    expect.soft(observed.committed).toEqual([B.name]);
  });

  target('project opens resolve in reverse intent order, real adoption', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    const held = gate();
    const readManifest = FolderBackend.prototype.readManifest;
    vi.spyOn(FolderBackend.prototype, 'readManifest').mockImplementation(async function (this: FolderBackend) {
      const project = await readManifest.call(this);
      if (project?.id === X) await held.pause(); // before _dir/_adoptProject
      return project;
    });
    function open(id: string) {
      const dir = new FakeDir(id);
      dir.seedText('project.json', JSON.stringify({ schemaVersion: 3, id, name: id, documents: [] }));
      return openProjectById({ projectId: id, backend: 'folder' }, {
        currentProject: () => null, isLinked: () => true,
        resolveLinkedOpen: async () => ({ kind: 'ready', dir: asDirHandle(dir) }), store: ps,
      });
    }
    const px = track(open(X));
    await held.entered;
    expect(await open(Y)).toBe('opened');
    expect(ps.getProject()?.id).toBe(Y);
    held.release();
    expect(await px).toBe('superseded');
    return { project: ps.getProject()?.id, backendProject: (await ps.getBackend()?.readManifest())?.id };
  }, observed => {
    // Today X adopts after Y; a checkpoint only AFTER openProjectById is too late.
    expect.soft(observed.project).toBe(Y);
    expect.soft(observed.backendProject).toBe(Y);
  });

  function projectDir(id: string, withSettings = false): FileSystemDirectoryHandle {
    const dir = new FakeDir(id);
    dir.seedText('project.json', JSON.stringify({
      schemaVersion: 3, id, name: id, documents: [],
      ...(withSettings ? { settingsRef: { ref: 'settings.json' } } : {}),
    }));
    return asDirHandle(dir);
  }

  // Folder and CONNECT opens (openProjectFolder) validate before closing the old project.
  // A missing or unreadable manifest or a CONNECT refusal keeps the old project, document
  // and editor and is reported once (plan-2760 D16, contract-documents-projects rule 1,
  // “No `project.json`, no project.”). Bundled and workspace opens close first, then read
  // the manifest. A failure after close leaves the empty state and the Projects list (plan-2718 D8).
  it('D8: a current project failure after close leaves no project, an empty scene and the Projects list', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    await ps.openProjectFolder(projectDir(X), { skipPermissionRequest: true });
    await store.openDocument(A.id);
    ps.attachToSceneStore(store);
    const leaving = ps.getReadProvider()!;
    const reactivate = vi.spyOn(leaving as FolderBackend, 'activate');
    const close = vi.spyOn(ps, 'closeProject');
    const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
    const failure = new Error('arriving backend activation failed');
    const activate = FolderBackend.prototype.activate;
    vi.spyOn(FolderBackend.prototype, 'activate').mockImplementation(async function (this: FolderBackend) {
      if (this.directory.name === Y) throw failure;
      return activate.call(this);
    });
    await expect(ps.openProjectFolder(projectDir(Y), { skipPermissionRequest: true }))
      .rejects.toMatchObject({ name: 'ProjectOpenFailedError', cause: failure });
    expect(close).toHaveBeenCalled();
    expect(ps.getProject()).toBeNull();
    expect(ps.getBackend()).toBeNull();
    expect(ps.getReadProvider()).toBeNull();
    expect(ps.getSnapshot().documents).toEqual([]);
    expect(store.openDocumentId).toBeNull();
    expect(viewer.currentScene).toBeNull();
    expect(viewer.currentModelUrl).toBeNull();
    expect(new URL(window.location.href).searchParams.get('doc')).toBeNull();
    expect(dashboard.getProjectsDashboardSnapshot()).toMatchObject({ open: true, view: 'projects' });
    expect(requestDashboard).toHaveBeenCalledTimes(1);
    expect(requestDashboard).toHaveBeenCalledWith({ kind: 'projects' });
    expect(reactivate).not.toHaveBeenCalled();
    expect(problems.getProblems()).toEqual([expect.objectContaining({ code: 'project-open-failed', title: expect.stringContaining(Y), detail: failure.message })]);
    expect(instructions.getInstructions()).toHaveLength(1);
  });

  it('D16: a missing manifest is refused before close: the old project stays and the named project is reported once', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    await ps.openProjectFolder(projectDir(X), { skipPermissionRequest: true });
    ps.attachToSceneStore(store);
    const close = vi.spyOn(ps, 'closeProject');
    const missing = asDirHandle(new FakeDir('Missing manifest'));
    expect(await ps.openProjectFolder(missing, { skipPermissionRequest: true })).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(ps.getProject()?.id).toBe(X);
    expect(problems.getProblems()).toEqual([expect.objectContaining({
      code: 'project-open-failed', title: expect.stringContaining('Missing manifest'),
      detail: 'No readable project.json in this folder.',
    })]);
    expect(instructions.getInstructions()).toHaveLength(1);
  });

  it('D16: each refusal reports only this attempt and leaves the kept project’s warnings intact', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    const dir = new FakeDir(X);
    dir.permissions.readwrite = 'denied';
    dir.seedText('project.json', JSON.stringify({ schemaVersion: 3, id: X, name: X, documents: [] }));
    const handle = asDirHandle(dir);
    expect(await ps.openProjectFolder(handle)).toBe(true);
    const warnings = ps.getSnapshot().warnings;
    expect(warnings).toContain('Write access was declined — the project opens read-only.');
    const missing = asDirHandle(new FakeDir('Missing manifest'));
    const detail = 'No readable project.json in this folder.';
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await ps.openProjectFolder(missing, { skipPermissionRequest: true })).toBe(false);
      expect(ps.getProject()?.id).toBe(X);
      expect(ps.getSnapshot().warnings).toEqual([detail]);
      expect(problems.getProblems().map(problem => problem.detail)).toEqual(Array(attempt).fill(detail));
    }
    await ps.acceptConfirmedProjectMetadata(ps.getProject()!, handle);
    expect(ps.getSnapshot().warnings).toEqual(warnings);
  });

  it('D16: an unreadable arriving manifest is refused before close: the old project, document and scene stay', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    await ps.openProjectFolder(projectDir(X), { skipPermissionRequest: true });
    await store.openDocument(A.id);
    ps.attachToSceneStore(store);
    const project = ps.getProject();
    const scene = viewer.currentScene;
    expect(project?.id).toBe(X);
    expect(store.openDocumentId).toBe(A.id);
    expect(scene?.name).toBe(A.name);
    const close = vi.spyOn(ps, 'closeProject');
    const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
    const failure = new Error('arriving manifest unavailable');
    const readManifest = FolderBackend.prototype.readManifest;
    vi.spyOn(FolderBackend.prototype, 'readManifest').mockImplementation(async function (this: FolderBackend) {
      if (this.directory.name === Y) throw failure;
      return readManifest.call(this);
    });
    await expect(ps.openProjectFolder(projectDir(Y), { skipPermissionRequest: true })).rejects.toBe(failure);
    expect(close).not.toHaveBeenCalled();
    expect(ps.getProject()).toBe(project);
    expect(store.openDocumentId).toBe(A.id);
    expect(viewer.currentScene).toBe(scene);
    expect(requestDashboard).not.toHaveBeenCalled();
    expect(problems.getProblems()).toEqual([expect.objectContaining({
      code: 'project-open-failed', title: expect.stringContaining(Y), detail: failure.message,
    })]);
    expect(instructions.getInstructions()).toHaveLength(1);
  });

  it('a stale project failure after the winner adopted never runs D8 cleanup or hides its overlay', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    const held = gate();
    const readManifest = FolderBackend.prototype.readManifest;
    vi.spyOn(FolderBackend.prototype, 'readManifest').mockImplementation(async function (this: FolderBackend) {
      if (this.directory.name === X) { await held.pause(); throw new Error('obsolete failure'); }
      return readManifest.call(this);
    });
    const opening = track(ps.openProjectFolder(projectDir(X), { skipPermissionRequest: true }).catch(e => e));
    await held.entered;
    expect(await ps.openProjectFolder(projectDir(Y), { skipPermissionRequest: true })).toBe(true);
    await store.openDocument(B.id);
    ps.attachToSceneStore(store);
    const snapshot = ps.getSnapshot();
    const backend = ps.getBackend();
    const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
    const unload = vi.spyOn(store, 'unloadForProjectSwitch');
    const hide = vi.mocked(overlay.hideInfoOverlay).mockClear();
    const publish = vi.fn();
    const off = ps.subscribe(publish);
    held.release();
    expect(await opening).toBeInstanceOf(OpenSupersededError);
    expect(ps.getSnapshot()).toBe(snapshot);
    expect(ps.getBackend()).toBe(backend);
    expect((await backend?.readManifest())?.id).toBe(Y);
    expect(store.openDocumentId).toBe(B.id);
    expect(viewer.currentScene?.name).toBe(B.name);
    expect(requestDashboard).not.toHaveBeenCalled();
    expect(unload).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    off();
  });

  it('SOL N4: a settings read finishing after supersession never applies settings to the winner', async () => {
    folderStore = new ProjectStore();
    const ps = folderStore;
    const held = gate();
    vi.spyOn(FolderBackend.prototype, 'readSettings').mockImplementation(async function (this: FolderBackend) {
      if (this.directory.name === X) await held.pause();
      return { $schema: 'rv-settings-bundle/1.0' };
    });
    const apply = vi.mocked(settings.applySettingsBundle).mockClear();
    const opening = track(ps.openProjectFolder(projectDir(X, true), { skipPermissionRequest: true }).catch(e => e));
    await held.entered;
    expect(await ps.openProjectFolder(projectDir(Y), { skipPermissionRequest: true })).toBe(true);
    const snapshot = ps.getSnapshot();
    const backend = ps.getBackend();
    const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
    held.release();
    expect(await opening).toBeInstanceOf(OpenSupersededError);
    expect(apply).not.toHaveBeenCalled();
    expect(ps.getSnapshot()).toBe(snapshot);
    expect(ps.getBackend()).toBe(backend);
    expect((await backend?.readManifest())?.id).toBe(Y);
    expect(getDraftScope()).toBe(Y);
    expect(requestDashboard).not.toHaveBeenCalled();
  });

  for (const window of ['connect flush', 'backend deactivation', 'close return'] as const) {
    it(`SOL N4: stale ${window} completion never clears the winner`, async () => {
      folderStore = new ProjectStore();
      const ps = folderStore;
      await ps.openProjectFolder(projectDir('leaving'), { skipPermissionRequest: true });
      const held = gate();
      let first = true;
      if (window === 'connect flush') {
        ps.setBeforeConnectDocumentClose(async () => { if (first) { first = false; await held.pause(); } });
      } else if (window === 'backend deactivation') {
        const backend = ps.getReadProvider() as FolderBackend;
        const deactivate = backend.deactivate.bind(backend);
        vi.spyOn(backend, 'deactivate').mockImplementation(async () => {
          await deactivate();
          if (first) { first = false; await held.pause(); }
        });
      } else {
        const close = ps.closeProject.bind(ps);
        vi.spyOn(ps, 'closeProject').mockImplementation(async context => {
          await close(context);
          if (first) { first = false; await held.pause(); }
        });
      }
      const opening = track(ps.openProjectFolder(projectDir(X), { skipPermissionRequest: true }).catch(e => e));
      await held.entered;
      expect(await ps.openProjectFolder(projectDir(Y), { skipPermissionRequest: true })).toBe(true);
      const snapshot = ps.getSnapshot();
      const backend = ps.getBackend();
      const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
      held.release();
      expect(await opening).toBeInstanceOf(OpenSupersededError);
      expect(ps.getSnapshot()).toBe(snapshot);
      expect(ps.getBackend()).toBe(backend);
      expect((await backend?.readManifest())?.id).toBe(Y);
      expect(getDraftScope()).toBe(Y);
      expect(requestDashboard).not.toHaveBeenCalled();
    });
  }

  target('D7: real parser rejects D after A was loaded', async () => {
    const v = await realViewer();
    await openTrackedDocument(v, A.id);
    expect(v.currentModelRoot?.getObjectByName(A.name!)).toBeDefined();
    // Keep storage and resolution real. These bytes fail in the actual GLTF
    // parser AFTER loadModel has cleared A, rather than throwing from a fake.
    // The container must reach the bytes path: this backend has no URL fallback.
    // The real GLTFLoader rejects the unsupported asset version inside it.
    const malformed = fakeGlb(D.name);
    const json = JSON.parse(new TextDecoder().decode(malformed.subarray(20)));
    json.asset.version = '1.0';
    malformed.set(new TextEncoder().encode(JSON.stringify(json)), 20);
    expect(isSelfContainedGlb(malformed.buffer as ArrayBuffer)).toBe(true);
    projects[0].files.set(D.path, malformed);
    const held = gate();
    const loadModel = v.loadModel.bind(v);
    vi.spyOn(v, 'loadModel').mockImplementation(async (url, opts) => {
      if (url.includes(D.path)) await held.pause();
      return loadModel(url, opts);
    });
    const reportsBefore = new Set(problems.getProblems().map(problem => problem.id));
    const noticesBefore = new Set(instructions.getInstructions().map(instruction => instruction.id));
    const requestDashboard = vi.mocked(dashboard.openProjectsDashboard).mockClear();
    const events: string[] = [];
    v.on('model-loaded', () => events.push('model-loaded'));
    v.on('document-opened', () => events.push('document-opened'));
    const opening = track(openTrackedDocument(v, D.id));
    const outcome = opening.then(() => null, error => error as Error);
    await Promise.race([
      held.entered,
      outcome.then(error => { throw new Error(`D finished before reaching the loadModel barrier: ${error?.message ?? 'opened successfully'}`); }),
    ]);
    held.release();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    return {
      root: v.currentModelRoot, scene: v.currentScene?.name,
      document: store.openDocumentId, draft: store.getSnapshot().draft?.name,
      url: new URL(window.location.href).searchParams.get('doc'),
      dashboardRequests: requestDashboard.mock.calls.length,
      dashboard: dashboard.getProjectsDashboardSnapshot(),
      reports: problems.getProblems().filter(problem => !reportsBefore.has(problem.id)),
      notices: instructions.getInstructions().filter(instruction => !noticesBefore.has(instruction.id)), events, reason: error!.message,
      reloadsOfA: vi.mocked(v.loadModel).mock.calls.filter(([url]) => url.includes(A.path)).length,
    };
  }, observed => {
    // Today the root is cleared, but the speculative D workspace remains and
    // the scene-store funnel supplies neither dashboard fallback nor report.
    expect.soft(observed.root).toBeNull();
    expect.soft(observed.scene).not.toBe(D.name);
    expect.soft(observed.document).toBeNull();
    expect.soft(observed.draft).not.toBe(D.name);
    expect.soft(observed.url).toBeNull();
    expect.soft(observed.dashboardRequests).toBe(1);
    expect.soft(observed.dashboard).toMatchObject({ open: true, view: 'project' });
    expect.soft(observed.reports).toHaveLength(1);
    expect.soft(observed.notices).toHaveLength(1);
    expect.soft(observed.reports[0]?.title + ' ' + observed.reports[0]?.detail).toContain(D.name!);
    expect.soft(observed.reports[0]?.detail).toBeTruthy();
    expect.soft(observed.reports[0]?.detail).toContain(observed.reason);
    expect.soft(observed.notices[0]?.text).toContain(D.name!);
    expect.soft(observed.notices[0]?.text).toContain(observed.reason);
    expect.soft(observed.events).toEqual([]);
    expect.soft(observed.reloadsOfA).toBe(0); // D7 explicitly rejects restoring A
  });

  target('replace lease survives B while a stale A reopen is held', async () => {
    await store.openDocument(A.id);
    const token = await store.tryLockForReplace();
    expect(token).not.toBeNull();
    const held = gate();
    const lookup = seams()._documentRowOrAdopt.bind(seams());
    vi.spyOn(seams(), '_documentRowOrAdopt').mockImplementation(async id => {
      const row = await lookup(id);
      if (id === A.id) await held.pause();
      return row;
    });
    const stale = track(store.openDocument(A.id));
    await held.entered;
    await store.openDocument(B.id);
    // These are already passing compatibility checks (rv-document-replace:770),
    // so keep them in setup. The lease is orthogonal to the open owner.
    expect(await store.reloadOpenDocumentForReplace(token!)).toBe('document-switched');
    expect(store.holdsReplaceLock(token)).toBe(true);
    expect(await store.tryLockForReplace()).toBeNull();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.unlockReplace(token);
    expect(store.holdsReplaceLock(token)).toBe(false);
    const next = await store.tryLockForReplace();
    expect(next).not.toBeNull();
    store.unlockReplace(token); // old token cannot release a newer generation
    expect(store.holdsReplaceLock(next)).toBe(true);
    expect(warnings).toHaveBeenCalledTimes(1);
    store.unlockReplace(next);
    expect(store.replaceLockOwner).toBeNull();
    held.release(); await stale;
    return { document: store.openDocumentId, scene: viewer.currentScene?.name };
  }, observed => {
    // The existing lease contract is green. The RED part is stale A resurrecting.
    expect.soft(observed.document).toBe(B.id);
    expect.soft(observed.scene).toBe(B.name);
  });

  target('unload completion cannot clear a newer B URL or source', async () => {
    await store.openDocument(A.id);
    const held = gate();
    const empty = viewer.loadEmptyScene.getMockImplementation()!;
    vi.spyOn(viewer, 'loadEmptyScene').mockImplementation(async () => {
      await empty(); // teardown complete, before SceneStore's post-await cleanup
      await held.pause();
    });
    const unloading = track(store.unloadForProjectSwitch());
    await held.entered;
    await store.openDocument(B.id);
    held.release(); await unloading;
    return {
      url: new URL(window.location.href).searchParams.get('doc'),
      document: store.openDocumentId, scene: viewer.currentScene?.name,
    };
  }, observed => {
    // Today unload clears ?doc=B after B has successfully opened.
    expect.soft(observed.url).toBe(B.id);
    expect.soft(observed.document).toBe(B.id);
    expect.soft(observed.scene).toBe(B.name);
  });

  target('stale finalizer cannot clear B loading while its viewer load is held', async () => {
    const a = gate(), b = gate();
    const load = viewer.loadScene.getMockImplementation()!;
    vi.spyOn(viewer, 'loadScene').mockImplementation(async (scene, trust, opts) => {
      await (scene.name === A.name ? a : b).pause();
      await load(scene, trust, opts);
    });
    const pa = track(store.openDocument(A.id)); await a.entered;
    const pb = track(store.openDocument(B.id)); await b.entered;
    a.release(); await pa;
    const loadingWhileBWaits = seams()._loading;
    b.release(); await pb;
    return loadingWhileBWaits;
  }, loading => { expect(loading).toBe(true); });

  target('viewer scene continuation after idle must recheck the document intent', async () => {
    const v = await realViewer();
    const idle = gate(), rowB = gate();
    const lookup = seams()._documentRowOrAdopt.bind(seams());
    vi.spyOn(seams(), '_documentRowOrAdopt').mockImplementation(async id => {
      const row = await lookup(id);
      if (id === B.id) await rowB.pause();
      return row;
    });
    let modelReturned = false;
    const loadModel = v.loadModel.bind(v);
    vi.spyOn(v, 'loadModel').mockImplementation(async (url, opts) => {
      const result = await loadModel(url, opts);
      if (url.includes(A.path)) modelReturned = true;
      return result;
    });
    const whenIdle = v.whenLoadingIdle.bind(v);
    vi.spyOn(v, 'whenLoadingIdle').mockImplementation(async () => {
      await whenIdle();
      // Armed only AFTER loadModel returned: _loadSceneInner phase 5, not
      // the model loader's earlier idle wait. No fake loader or event emitter.
      if (modelReturned && v.currentScene?.name === A.name) await idle.pause();
    });
    const events: string[] = [];
    v.on('scene-loaded', ({ scene }) => events.push(scene.name));
    const pa = track(store.openDocument(A.id)); await idle.entered;
    const pb = track(store.openDocument(B.id)); await rowB.entered;
    const afterBIntent = events.length;
    idle.release(); await pa;
    rowB.release(); await pb;
    return events.slice(afterBIntent);
  }, events => {
    // Today sceneGeneration is unchanged while B waits for its row, so A
    // still emits scene-loaded. Intent allocation must precede that lookup.
    expect(events).toEqual([B.name]);
  });


  it('two current document failures report once each across the nested load/document catches', async () => {
    await store.openDocument(A.id);
    viewer.loadScene.mockRejectedValue(new Error('GLB bytes rejected'));
    await expect(store.openDocument(B.id)).rejects.toThrow('GLB bytes rejected');
    await expect(store.openDocument(C.id)).rejects.toThrow('GLB bytes rejected');
    expect(problems.getProblems()).toHaveLength(2);
    expect(problems.getProblems()).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'open-failed', title: expect.stringContaining(B.name!), detail: 'GLB bytes rejected' }),
      expect.objectContaining({ code: 'open-failed', title: expect.stringContaining(C.name!), detail: 'GLB bytes rejected' }),
    ]));
    expect(instructions.getInstructions()).toHaveLength(2);
    expect(store.openDocumentId).toBeNull();
    expect(viewer.currentScene).toBeNull();
  });

  it('a late ordinary failure after the winner succeeds cannot report or clear the winner', async () => {
    const held = gate();
    const load = viewer.loadScene.getMockImplementation()!;
    viewer.loadScene.mockImplementation(async (scene, trust, opts) => {
      if (scene.name === A.name) { await held.pause(); throw new Error('losing bytes rejected'); }
      await load(scene, trust, opts);
    });
    const opening = store.openDocument(A.id);
    const outcome = opening.catch(error => error);
    jobs.push(outcome);
    await held.entered;
    await store.openDocument(B.id);
    held.release();
    expect(await outcome).toBeInstanceOf(OpenSupersededError);
    expect(store.openDocumentId).toBe(B.id);
    expect(problems.getProblems()).toEqual([]);
    expect(instructions.getInstructions()).toEqual([]);
    expect(viewer.loadEmptyScene).not.toHaveBeenCalled();
  });

  it('D9: a legacy editor handoff failure retains its existing cleanup and reporting behavior', async () => {
    await store.openDocument(A.id);
    viewer.loadScene.mockRejectedValueOnce(new Error('editor handoff bytes rejected'));
    const openContext = documentOpenContext(B.id);
    markEditorSceneOpen(openContext);
    await expect(withOpenIntentMode('hmi', () => store.openScene(B.id, { modeDecidedByCaller: true, openContext })))
      .rejects.toThrow('editor handoff bytes rejected');
    expect(viewer.loadEmptyScene).not.toHaveBeenCalled();
    expect(problems.getProblems()).toEqual([]);
    expect(instructions.getInstructions()).toEqual([]);
  });

  it('D10: a current transient failure rolls back the workspace and reports once', async () => {
    await store.openDocument(A.id);
    const before = store.getSnapshot();
    const url = window.location.href;
    viewer.loadScene.mockRejectedValueOnce(new Error('shared bytes rejected'));
    await expect(store.openTransient({ ...viewer.currentScene!, name: 'Shared failure' }))
      .rejects.toThrow('shared bytes rejected');
    expect(store.openDocumentId).toBe(A.id);
    expect(store.getSnapshot().draft?.name).toBe(before.draft?.name);
    expect(window.location.href).toBe(url);
    expect(viewer.loadEmptyScene).not.toHaveBeenCalled();
    expect(problems.getProblems()).toEqual([expect.objectContaining({ code: 'open-failed', title: expect.stringContaining('Shared failure'), detail: 'shared bytes rejected' })]);
    expect(instructions.getInstructions()).toHaveLength(1);
  });

  it('a superseded transient failure cannot roll back the completed winner', async () => {
    await store.openDocument(A.id);
    const held = gate();
    const load = viewer.loadScene.getMockImplementation()!;
    vi.spyOn(viewer, 'loadScene').mockImplementation(async (scene, trust, opts) => {
      if (scene.name === 'Shared loser') { await held.pause(); throw new Error('shared bytes rejected'); }
      await load(scene, trust, opts);
    });
    const shared = { ...viewer.currentScene!, name: 'Shared loser', edits: { ops: [], settings: {} } };
    const opening = store.openTransient(shared);
    const outcome = opening.then(() => null, error => error);
    jobs.push(outcome);
    await held.entered;
    await store.openDocument(B.id);
    const baseline = { scene: viewer.currentScene, snapshot: store.getSnapshot(), url: window.location.href };
    held.release();
    expect(await outcome).toBeInstanceOf(OpenSupersededError);
    expect(viewer.currentScene).toBe(baseline.scene);
    expect(store.getSnapshot()).toEqual(baseline.snapshot);
    expect(store.openDocumentId).toBe(B.id);
    expect(window.location.href).toBe(baseline.url);
    expect(problems.getProblems()).toEqual([]);
    expect(instructions.getInstructions()).toEqual([]);
  });

  it('placement geometry cannot attach or publish after its open loses ownership', async () => {
    const harness = setupPlanner();
    plannerHarnesses.push(harness);
    const planner = harness.plugin, instancer = planner.placements;
    await internals(planner)._catalogsLoaded;
    const held = gate();
    const geometry = planner['_loadPlacementGeometry'].bind(planner);
    const geometryHost = planner as unknown as { _loadPlacementGeometry: typeof geometry };
    let losingNode: Object3D | undefined;
    const geometryCalls = vi.spyOn(geometryHost, '_loadPlacementGeometry').mockImplementation(async (...args) => {
      const node = await geometry(...args);
      if (args[0].id === 'loser') { losingNode = node; await held.pause(); }
      return node;
    });
    const release = vi.spyOn(instancer, 'release');
    // Restore rejects stale blob URLs before geometry; the controllable loader accepts this stable fixture URL.
    // A data URL passes restore's stable-URL rule and supplies local bytes to ModelCache's blob-cache pass-through.
    // HTTP fixture URLs fetch BEFORE the harness's loadAsync seam; an unreachable host never reaches geometry.
    const glbUrl = 'data:model/gltf-binary;base64,' + btoa(String.fromCharCode(...fakeGlb('placement-owner-barrier')));
    if (!glbUrl) throw new Error('The placement barrier requires a GLB fixture URL.');
    const row = (id: string): PlacedComponent => ({
      id, catalogId: GLB_ENTRY.id, glbUrl, label: id,
      position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
    });
    const first = documentOpenContext('losing placements');
    const opening = planner.applyPlacements({ placements: [row('loser'), row('never-started')], catalogUrls: [] }, () => owns(first));
    const outcome = opening.then(() => null, error => error);
    jobs.push(outcome);
    await Promise.race([held.entered, outcome.then(error => { throw new Error('Placement restore finished before the geometry barrier', { cause: error }); })]);
    expect(geometryCalls).toHaveBeenCalledWith(expect.objectContaining({ id: 'loser' }), glbUrl, expect.any(Function));
    expect(losingNode?.parent).toBeNull();
    expect([...instancer.bakeRegistry.instances].some(instance => instance.root === losingNode)).toBe(true);
    const winner = documentOpenContext('winning placements');
    await planner.applyPlacements({ placements: [row('winner')], catalogUrls: [] }, () => owns(winner));
    const winnerNode = internals(planner)._objectMap.get('winner')!;
    expect(winnerNode).toBeDefined();
    const afterWinner = harness.viewer.emit.mock.calls.length;
    held.release();
    expect(await outcome).toBeInstanceOf(OpenSupersededError); // escapes per-item isolation
    expect(losingNode?.parent).toBeNull();
    expect(internals(planner)._objectMap.has('loser')).toBe(false);
    expect(internals(planner)._objectMap.has('never-started')).toBe(false);
    expect(harness.store.getSnapshot().placed.map(item => item.id)).toEqual(['winner']);
    expect(harness.viewer.emit.mock.calls.slice(afterWinner)).toEqual([]);
    expect(release).toHaveBeenCalledWith(losingNode);
    expect(release).not.toHaveBeenCalledWith(winnerNode);
    expect([...instancer.bakeRegistry.instances].some(instance => instance.root === losingNode)).toBe(false);
    expect([...instancer.bakeRegistry.instances].some(instance => instance.root === winnerNode)).toBe(true);
  });

  for (const phase of ['departure', 'load', 'return'] as const) {
    target(`dashboard handoff superseded during editor ${phase}`, async () => {
      const held = gate();
      const modes: WorkingSceneOpenModes = {
        activeMode: 'editor', list: () => [{ id: 'hmi' }, { id: 'editor' }],
        setMode(id) { modes.activeMode = id; },
        async setModeAsync(id, context) {
          if (phase === 'departure') await held.pause();
          if (context?.current?.() === false) return false;
          modes.activeMode = id;
          return true;
        },
        async requestMode(id, _token, current) {
          if (phase === 'return') await held.pause();
          if (current?.() === false) return false;
          modes.activeMode = id;
          return true;
        },
      };
      const handoff = track(openDocumentAsWorkingScene({ modes }, {
        async openScene(id, opts) {
          if (phase === 'load') await held.pause();
          // D6: SceneStore.openScene forwards its committed context to openDocument.
          await store.openDocument(id, opts);
        },
      }, TIERED, A.id));
      await held.entered;
      const before = h.pendingAssets.length;
      // Another entry point need not enter the host's queue (e.g. MCP).
      await store.openDocument(B.id);
      modes.activeMode = 'hmi';
      held.release(); await handoff;
      return {
        document: store.openDocumentId, identity: getOpenDocumentBase(),
        mode: modes.activeMode, pending: h.pendingAssets.slice(before),
      };
    }, observed => {
      // Today running handoffs can publish A and request editor AFTER B.
      expect.soft(observed.document).toBe(B.id);
      expect.soft(observed.identity).toMatchObject({ kind: 'document', documentId: B.id });
      expect.soft(observed.mode).toBe('hmi');
      expect.soft(observed.pending).toEqual([]);
    });
  }

  target('queued handoff cannot start after a newer direct document intent', async () => {
    const held = gate();
    const modes: WorkingSceneOpenModes = {
      activeMode: 'hmi', list: () => [{ id: 'hmi' }, { id: 'editor' }],
      setMode(id) { modes.activeMode = id; },
      requestMode(id, _token, current) { if (current?.() === false) return false; modes.activeMode = id; return true; },
    };
    const starts: string[] = [];
    const workingStore = {
      async openScene(id: string, opts?: { modeDecidedByCaller?: boolean; openContext?: DocumentOpenContext }) {
        starts.push(id);
        if (id === A.id) await held.pause();
        await store.openDocument(id, opts);
      },
    };
    const running = track(openDocumentAsWorkingScene({ modes }, workingStore, TIERED, A.id, undefined, 'editor'));
    await held.entered;
    const queued = track(openDocumentAsWorkingScene({ modes }, workingStore, TIERED, C.id, undefined, 'editor'));
    await store.openDocument(B.id); // B is later than BOTH queued actions
    held.release();
    await Promise.all([running, queued]);
    return { document: store.openDocumentId, starts };
  }, observed => {
    expect.soft(observed.document).toBe(B.id);
    expect.soft(observed.starts).not.toContain(C.id);
  });
});
