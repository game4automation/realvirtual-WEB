// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Decision Thomas, 2026-11-13: "when switching the project, unload the model".
 *
 * Before: switching DemoRealvirtual → Festo in the dashboard named Festo in the
 * activity bar while the viewport and `?doc=` still showed the demo document,
 * and a reload went back to it. Three layers are pinned here:
 *
 *  1. `SceneStore.unloadForProjectSwitch` — the existing teardown (`delete()`'s
 *     branch, `RVViewer.loadEmptyScene`), `?doc=` out of the URL, no write;
 *  2. `switchProjectThenUnload` against a REAL `ProjectStore` and real folder
 *     projects — the sequence the dashboard runs for a row click and for Add:
 *     the store's own dirty guard decides first (Cancel = no switch, model
 *     kept), a failed open keeps the model, only a real switch unloads;
 *  3. an open asset editor: its prompt first (Cancel = nothing happens), the
 *     editor closed and its way back awaited BEFORE the switch and unload
 *     (decision Thomas 2026-11-13, order updated by #985). A failed open
 *     restores the editor against the original backend.
 *
 * `web_project_open` is covered beside its siblings in
 * `rv-mcp-project-list-linked.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { SceneStore, type ProjectSwitchUnloadOutcome } from '../src/core/hmi/scene/scene-store';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { ProjectStore } from '../src/core/project/project-store';
import { prepareOpen } from '../src/core/engine/rv-document-open';
import { DEMO_PROJECT_ID, DEMO_PROJECT_NAME } from '../src/core/project/backends/bundled-backend';
import { WORKSPACE_DEFAULT_PROJECT_ID } from '../src/core/project/rv-workspace-default';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { rowOpenBackend } from '../src/core/hmi/projects/bundled-project-rows';
import { openProjectById } from '../src/core/hmi/projects/open-project-by-id';
import {
  projectSwitched,
  switchProjectThenUnload,
  unloadAfterProjectSwitch,
  type ProjectSwitchViewerLike,
} from '../src/core/hmi/projects/unload-after-project-switch';
import { trackEditorLifecycle } from '../src/core/editor/rv-editor-lifecycle';

// ─── 1. The scene store's unload ────────────────────────────────────────

interface FakeViewer {
  loadScene: (s: RvScene) => Promise<void>;
  loadEmptyScene: () => Promise<void>;
  getPlugin: <T>(id: string) => T | undefined;
  availableModels: { url: string; label: string }[];
  currentScene: RvScene | null;
  currentModelUrl: string | null;
}

function makeViewer(): FakeViewer {
  const v: FakeViewer = {
    availableModels: [{ url: '/models/Demo.glb', label: 'Demo' }],
    currentScene: null,
    currentModelUrl: null,
    loadScene: vi.fn(async (s: RvScene) => {
      v.currentScene = s;
      v.currentModelUrl = s.base.kind === 'builtin' ? s.base.url : null;
    }),
    loadEmptyScene: vi.fn(async () => { v.currentScene = null; v.currentModelUrl = null; }),
    getPlugin: () => undefined,
  };
  return v;
}

function params(): URLSearchParams {
  return new URL(window.location.href).searchParams;
}

describe('SceneStore.unloadForProjectSwitch', () => {
  let originalUrl: string;
  let viewer: FakeViewer;
  let store: SceneStore;

  beforeEach(() => {
    originalUrl = window.location.href;
    localStorage.clear();
    viewer = makeViewer();
    store = new SceneStore(viewer as unknown as ConstructorParameters<typeof SceneStore>[0]);
  });

  afterEach(() => {
    store.dispose();
    window.history.replaceState(window.history.state, '', originalUrl);
  });

  it('clears the model through loadEmptyScene and takes ?doc= out of the URL', async () => {
    await store.openBuiltin('/models/Demo.glb', 'Demo');
    window.history.replaceState(window.history.state, '',
      `${window.location.pathname}?doc=doc_old&mode=planner`);
    expect(viewer.currentModelUrl).toBe('/models/Demo.glb');

    const out = await store.unloadForProjectSwitch();

    expect(out.unloaded).toBe(true);
    expect(viewer.loadEmptyScene).toHaveBeenCalledTimes(1);
    expect(viewer.currentScene).toBeNull();
    expect(params().get('doc')).toBeNull();
    expect(params().get('scene')).toBeNull();
    // Unrelated parameters stay — the mode is the user's, not the document's.
    expect(params().get('mode')).toBe('planner');
    expect(store.getSnapshot().dirty).toBe(false);
    // Nothing is left armed that could write into the arriving project.
    expect(store.hasUnpersistedWork()).toBe(false);
  });

  it('with nothing loaded it touches no model but still clears a stale ?doc=', async () => {
    window.history.replaceState(window.history.state, '', `${window.location.pathname}?doc=doc_old`);

    const out = await store.unloadForProjectSwitch();

    expect(out).toMatchObject({ unloaded: false, reason: 'nothing-loaded' });
    expect(viewer.loadEmptyScene).not.toHaveBeenCalled();
    expect(params().get('doc')).toBeNull();
  });

  it('cancelPendingAutosave reports and drops nothing when no write is armed', () => {
    expect(store.cancelPendingAutosave()).toBe(false);
  });
});

// ─── 2. The dashboard's switch sequence against a real ProjectStore ─────

function projectDir(id: string, name: string): FakeDir {
  const root = new FakeDir(name);
  root.seedText('project.json', JSON.stringify({ schemaVersion: 3, id, name, documents: [] }));
  return root;
}

interface FakeScene {
  dirty: boolean;
  unload: Mock<() => Promise<ProjectSwitchUnloadOutcome>>;
}

function attachFakeScene(store: ProjectStore): FakeScene {
  const scene: FakeScene = {
    dirty: false,
    unload: vi.fn(async (): Promise<ProjectSwitchUnloadOutcome> => ({ unloaded: true, previousDoc: 'doc_demo' })),
  };
  store.attachToSceneStore({
    setSceneHydrator: () => {},
    getSnapshot: () => ({ dirty: scene.dirty, draft: { name: 'Demo scene' } }),
    hasUnpersistedWork: () => false,
  });
  return scene;
}

/** The host's row-click wiring: `openProjectById` through `switchProjectThenUnload`. */
function clickRow(
  store: ProjectStore,
  scene: FakeScene,
  target: { id: string; dir?: FakeDir },
  viewer: ProjectSwitchViewerLike = { modes: { activeMode: 'planner' } },
) {
  const isLinked = target.dir !== undefined;
  const backend = rowOpenBackend(target.id, { isLinked, members: store.getBundledRegistry().list() });
  return switchProjectThenUnload(
    store,
    openContext => openProjectById(
      { projectId: target.id, backend, browserFolder: isLinked },
      {
        currentProject: () => null,
        isLinked: () => isLinked,
        resolveLinkedOpen: async () => target.dir
          ? { kind: 'ready', dir: asDirHandle(target.dir) }
          : { kind: 'missing' },
        store,
      }, openContext,
    ),
    (r) => r === 'opened',
    { unloadForProjectSwitch: scene.unload },
    viewer,
    { askEditor: true },
  );
}

describe('dashboard project switch (switchProjectThenUnload + real ProjectStore)', () => {
  let store: ProjectStore;
  let scene: FakeScene;

  beforeEach(async () => {
    store = new ProjectStore();
    scene = attachFakeScene(store);
    expect(await store.openProjectFolder(asDirHandle(projectDir('prj_demo', 'Demo')))).toBe(true);
  });

  afterEach(async () => {
    store.setDirtyGuard(null);
    await store.closeProject();
  });

  it('a successful switch unloads the model of the project that was left', async () => {
    const { result, unload } = await clickRow(store, scene, { id: 'prj_festo', dir: projectDir('prj_festo', 'Festo') });

    expect(result).toBe('opened');
    expect(store.getProject()?.name).toBe('Festo');
    expect(scene.unload).toHaveBeenCalledTimes(1);
    expect(unload).toMatchObject({ unloaded: true, previousDoc: 'doc_demo' });
  });

  it('opens the Browser project from the bundled demo and unloads the demo model', async () => {
    vi.spyOn(store.getBundledBackend(), 'readManifest').mockResolvedValue({
      schemaVersion: 3, id: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME, documents: [],
    });
    expect(await store.openDemoProject()).toBe(true);
    expect(store.getSnapshot().backendKind).toBe('bundled');

    const { result } = await clickRow(store, scene, { id: WORKSPACE_DEFAULT_PROJECT_ID });

    expect(result).toBe('opened');
    expect(store.getProject()?.id).toBe(WORKSPACE_DEFAULT_PROJECT_ID);
    expect(store.getSnapshot().backendKind).toBe('browser');
    expect(scene.unload).toHaveBeenCalledOnce();
  });

  it('unsaved changes raise the guard; Cancel keeps the project AND the model', async () => {
    const { documentOpenContext, owns } = await import('../src/core/engine/rv-document-open');
    const running = documentOpenContext('A');
    scene.dirty = true;
    const guard = vi.fn(async () => {
      expect(owns(running)).toBe(true);
      return 'cancel' as const;
    });
    store.setDirtyGuard(guard);

    const { result, unload } = await clickRow(store, scene, { id: 'prj_festo', dir: projectDir('prj_festo', 'Festo') });

    expect(guard).toHaveBeenCalledTimes(1);
    expect(owns(running)).toBe(true);
    expect(result).toBe('cancelled');
    expect(store.getProject()?.name).toBe('Demo');
    expect(scene.unload).not.toHaveBeenCalled();
    expect(unload).toBeNull();
  });

  it('unsaved changes answered with proceed switch and unload, guard first', async () => {
    scene.dirty = true;
    const order: string[] = [];
    store.setDirtyGuard(async () => { order.push('guard'); return 'proceed' as const; });
    scene.unload.mockImplementationOnce(async () => {
      order.push(`unload in ${store.getProject()?.name}`);
      return { unloaded: true, previousDoc: null };
    });

    await clickRow(store, scene, { id: 'prj_festo', dir: projectDir('prj_festo', 'Festo') });

    expect(order).toEqual(['guard', 'unload in Festo']);
  });

  it('a failed switch (no project.json) keeps the model', async () => {
    const { result, unload } = await clickRow(store, scene, { id: 'prj_broken', dir: new FakeDir('Broken') });

    expect(result).toBe('cancelled');
    expect(scene.unload).not.toHaveBeenCalled();
    expect(unload).toBeNull();
  });

  // ── Asset editor open (decision Thomas 2026-11-13: close it) ──────────

  /** A mode manager in the editor, whose departure runs an async way back. */
  function editorModes(guardAnswer: boolean, log: string[]) {
    const modes = {
      activeMode: 'editor' as string,
      list: () => [{ id: 'hmi' }, { id: 'planner' }, { id: 'editor' }],
      runExitGuards: vi.fn(async (to: string) => { log.push(`guard->${to}`); return guardAnswer; }),
      setRestriction: vi.fn(),
      setMode: vi.fn((id: string) => {
        modes.activeMode = id;
        log.push(`leave->${id}`);
        // The editor's way back (scene restore) — the unload must wait for it.
        trackEditorLifecycle(new Promise<void>((resolve) => setTimeout(() => {
          log.push('editor-restored');
          resolve();
        }, 20)));
      }),
    };
    return modes;
  }

  it('keeps the bound draft attached until the project guard accepts the switch', async () => {
    const modes = editorModes(true, []);
    const open = vi.fn(async () => true);
    const source = {
      getBackend: () => store.getBackend(),
      boundSceneDrafts: () => [{}],
      guardPlannerArrival: async () => false,
    };
    const out = await switchProjectThenUnload(source, open, Boolean, { unloadForProjectSwitch: scene.unload }, { modes }, { askEditor: true });
    expect(out.editor).toBe('cancelled');
    expect(open).not.toHaveBeenCalled();
    expect(modes.setMode).not.toHaveBeenCalled();
  });

  it('settles the editor return against the old backend before opening the project', async () => {
    const log: string[] = [];
    const modes = editorModes(true, log);
    await switchProjectThenUnload(store, async () => {
      log.push('open');
      return true;
    }, Boolean, { unloadForProjectSwitch: scene.unload }, { modes }, { askEditor: true });
    expect(log.slice(0, 4)).toEqual(['guard->hmi', 'leave->hmi', 'editor-restored', 'open']);
  });

  it('editor open: asks its prompt, closes the editor, switches, THEN unloads', async () => {
    const log: string[] = [];
    const modes = editorModes(true, log);
    scene.unload.mockImplementationOnce(async () => {
      log.push(`unload in ${store.getProject()?.name}`);
      return { unloaded: true, previousDoc: 'doc_demo' };
    });

    const out = await clickRow(store, scene, { id: 'prj_festo', dir: projectDir('prj_festo', 'Festo') }, { modes });

    expect(out.result).toBe('opened');
    expect(out.editor).toBe('closed');
    expect(modes.activeMode).toBe('hmi');
    expect(log).toEqual(['guard->hmi', 'leave->hmi', 'editor-restored', 'unload in Festo']);
  });

  it('editor open: Cancel on its prompt = no switch, editor and model stay', async () => {
    const log: string[] = [];
    const modes = editorModes(false, log);

    const out = await clickRow(store, scene, { id: 'prj_festo', dir: projectDir('prj_festo', 'Festo') }, { modes });

    expect(out).toMatchObject({ result: null, unload: null, editor: 'cancelled' });
    expect(store.getProject()?.name).toBe('Demo');
    expect(modes.setMode).not.toHaveBeenCalled();
    expect(scene.unload).not.toHaveBeenCalled();
  });

  it('keeps the editor parked when a newer switch is prepared before the first is refused', async () => {
    const modes = editorModes(true, []);
    const out = await switchProjectThenUnload(store, async request => {
      expect(modes.activeMode).toBe('hmi');
      prepareOpen('project-switch', 'newer switch');
      expect(request.current()).toBe(true);
      return false;
    }, Boolean, { unloadForProjectSwitch: scene.unload }, { modes }, { askEditor: true });

    expect(out).toMatchObject({ result: false, unload: null, editor: 'closed' });
    expect(modes.setMode).not.toHaveBeenCalledWith('editor');
    expect(modes.activeMode).toBe('hmi');
    expect(scene.unload).not.toHaveBeenCalled();
  });

  it('editor open: a failed open leaves the editor open and the model on screen', async () => {
    const log: string[] = [];
    const modes = editorModes(true, log);
    const original = store.getBackend();

    const out = await clickRow(store, scene, { id: 'prj_broken', dir: new FakeDir('Broken') }, { modes });

    expect(log).toEqual(['guard->hmi', 'leave->hmi', 'editor-restored', 'leave->editor', 'editor-restored']);
    expect(store.getBackend()).toBe(original);
    expect(store.getProject()?.id).toBe('prj_demo');
    expect(out).toMatchObject({ result: 'cancelled', unload: null, editor: 'kept' });
    expect(modes.activeMode).toBe('editor');
    expect(scene.unload).not.toHaveBeenCalled();
  });
});

// ─── 3. The small rules ─────────────────────────────────────────────────

describe('switch identity and the helper', () => {
  it('a switch is a NEW backend object, not a new id', () => {
    const a = {};
    expect(projectSwitched(a, a)).toBe(false);
    expect(projectSwitched(a, {})).toBe(true);
    expect(projectSwitched(a, null)).toBe(false);
  });

  it('answers without a scene store instead of throwing', async () => {
    expect(await unloadAfterProjectSwitch(null, null)).toMatchObject({ unloaded: false, reason: 'no-scene-store' });
  });
});
