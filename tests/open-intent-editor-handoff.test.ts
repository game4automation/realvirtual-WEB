// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBase } from '../src/core/editor/rv-asset-document';

// Match the private store's identity-based withdrawal without needing the private tree.
const pending = vi.hoisted(() => ({
  value: null as AssetBase | null,
  set(base: AssetBase) { this.value = base; return base; },
  take(expected?: AssetBase) {
    if (expected && this.value !== expected) return null;
    const value = this.value;
    this.value = null;
    return value;
  },
}));
vi.mock('@rv-private/plugins/asset-editor/shared/pending-open-store', () => ({
  setPendingAssetOpen: (base: AssetBase) => pending.set(base),
  peekPendingAssetOpen: () => pending.value,
  takePendingAssetOpen: (expected?: AssetBase) => pending.take(expected),
}));

import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { assertOwns, currentOpenIntent, documentOpenContext, prepareOpen, type OpenRequest } from '../src/core/engine/rv-document-open';
import { getOpenDocumentBase, setOpenDocumentBase, sceneDocumentBase, documentBase } from '../src/core/editor/active-asset-store';
import { openDocumentAsWorkingScene, type WorkingSceneStore } from '../src/core/hmi/projects/dashboard-document-open';
import { dashboardOpenContext, runDashboardOpenChain } from '../src/core/hmi/projects/dashboard-open-chain';
import { openProjectDocument, openRecentEntry, type OpenRecentDeps, type OpenRecentResult } from '../src/core/hmi/projects/open-recent-entry';
import type { TieredDocumentEntry } from '../src/core/project/rv-project-tiers';
import type { RecentDocumentEntry } from '../src/core/project/rv-project-recents';
import { resetProjectsDashboardForTests } from '../src/core/hmi/projects/projects-dashboard-store';

function barrier() {
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, async pause() { reached(); await held; } };
}

const documents = ['A', 'B', 'C'].map(id => ({
  id, name: id, path: `${id}.glb`, section: 'scenes', tier: 'user',
})) as TieredDocumentEntry[];

function fixture() {
  const commits: string[] = [], editorAssets: Array<string | undefined> = [];
  const host: ModeHost = {
    viewer: { whenSceneReady: async () => {} } as unknown as ModeHost['viewer'],
    pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
    enablePlugin() {}, disablePlugin() {}, callPlugin() {}, setContext() {},
    emit(event, data) {
      if (event !== 'mode-changed') return;
      commits.push(data.to);
      if (data.to === 'editor') {
        // The editor's activation consumes an explicit request, otherwise the live document.
        const base = pending.take() ?? getOpenDocumentBase();
        editorAssets.push(base?.kind === 'document' ? base.documentId : undefined);
      }
    },
  };
  const modes = new ModeManager(host);
  for (const id of ['hmi', 'editor', 'planner']) modes.register({ id, label: id });
  modes.setMode('hmi');
  let document: string | null = null;
  const loads: string[] = [];
  const beforeLoad: { run?: (id: string) => Promise<void> } = {};
  const store: WorkingSceneStore = {
    async openScene(id, opts) {
      if (!opts?.openContext) throw new Error('The handoff must pass its opening context');
      assertOwns(opts.openContext);
      loads.push(id);
      if (beforeLoad.run) await beforeLoad.run(id);
      assertOwns(opts.openContext);
      document = id;
      setOpenDocumentBase(sceneDocumentBase(id, id));
    },
  };
  const deps: OpenRecentDeps = {
    modes,
    currentProject: () => ({ id: 'P', backend: 'folder' }),
    isLinked: () => true,
    resolveLinkedOpen: async () => ({ kind: 'ready', dir: {} as FileSystemDirectoryHandle }),
    store: {
      openBundledProject: async () => true,
      openWorkspaceProject: async () => true,
      openRecentProject: async () => true,
      openProjectFolder: async () => true,
    },
    isDemoProject: () => false,
    documents: () => documents,
    openDocument: (id, token, target, context) =>
      openDocumentAsWorkingScene({ modes }, store, documents, id, token, target, context),
    forgetRecent() {}, notify() {},
  };
  const recent = (id: string, target: string, openContext?: OpenRequest) => openRecentEntry({
    projectId: 'P', backend: 'folder', documentId: id, documentName: id,
    documentPath: `${id}.glb`, projectName: 'P', openedAt: new Date().toISOString(),
  } satisfies RecentDocumentEntry, deps, { lastMode: target, openContext });
  const busy: boolean[] = [], messages: string[] = [];
  const dashboard = (id: string, target: string) => {
    let result: Promise<OpenRecentResult> | undefined;
    runDashboardOpenChain(openContext => {
      result = openProjectDocument({
        projectId: 'P', backend: 'folder', documentId: id, projectName: 'P', targetMode: target,
      }, { ...deps, openContext, forget() {} });
      return result;
    }, undefined, id, { modes }, value => busy.push(value), value => messages.push(value));
    return result;
  };
  return { modes, store, commits, editorAssets, loads, beforeLoad, deps, recent, dashboard, busy, messages,
    document: () => document };
}

beforeEach(() => {
  localStorage.clear();
  pending.value = null;
  setOpenDocumentBase(null);
  resetProjectsDashboardForTests();
});

describe('ModeManager navigation admission', () => {
  it('drops a superseded deferred editor commit even without another mode request', async () => {
    const fx = fixture(), held = barrier();
    let current = true;
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const switching = fx.modes.setModeAsync('editor', { current: () => current });
    await held.entered;
    try { current = false; }
    finally { held.release(); }
    expect(await switching).toBe(false);
    expect(fx.modes.activeMode).toBe('hmi');
    expect(fx.commits).toEqual(['hmi']);
  });

  it('a stale call cannot cancel a newer deferred switch', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.registerEnterGuard('planner', async () => { await held.pause(); return true; });
    const switching = fx.modes.setModeAsync('planner', { current: () => true });
    await held.entered;
    try {
      expect(await fx.modes.setModeAsync('editor', { current: () => false })).toBe(false);
      expect(await fx.modes.requestMode('editor', undefined, () => false)).toBe(false);
    } finally { held.release(); }
    expect(await switching).toBe(true);
    expect(fx.modes.activeMode).toBe('planner');
  });

  it('a button without a predicate retains the lock through its deferred switch', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const switching = fx.modes.requestMode('editor');
    await held.entered;
    try {
      expect(fx.modes.isSwitchLocked).toBe(true);
      expect(fx.modes.acquireSwitchLock()).toBeNull();
    } finally { held.release(); }
    expect(await switching).toBe(true);
    expect(fx.modes.activeMode).toBe('editor');
    expect(fx.modes.isSwitchLocked).toBe(false);
  });

  it('concurrent exit-guard callers never start a second prompt', async () => {
    const fx = fixture(), held = barrier();
    let prompts = 0;
    fx.modes.registerExitGuard('hmi', async () => { prompts++; await held.pause(); return true; });
    const first = fx.modes.runExitGuards('editor');
    await held.entered;
    try {
      expect(await fx.modes.runExitGuards('planner')).toBe(false);
      expect(await fx.modes.requestMode('planner')).toBe(false);
      expect(prompts).toBe(1);
    } finally { held.release(); }
    expect(await first).toBe(true);
    expect(fx.modes.isSwitchLocked).toBe(false);
  });

  it('an older deferred finalizer cannot release a newer exit-guard prompt', async () => {
    const fx = fixture(), enter = barrier(), exit = barrier();
    let current = true;
    fx.modes.registerEnterGuard('editor', async () => { await enter.pause(); return true; });
    const first = fx.modes.requestMode('editor', undefined, () => current);
    await enter.entered;
    fx.modes.registerExitGuard('hmi', async () => { await exit.pause(); return true; });
    const second = fx.modes.requestMode('planner', undefined, () => true);
    await exit.entered;
    try {
      current = false;
      enter.release();
      expect(await first).toBe(false);
      expect(fx.modes.isSwitchLocked).toBe(true);
      expect(fx.modes.acquireSwitchLock()).toBeNull();
    } finally { enter.release(); exit.release(); }
    expect(await second).toBe(true);
    expect(fx.modes.activeMode).toBe('planner');
  });
});

describe('editor handoff navigation entries', () => {
  for (const entry of ['recent', 'dashboard'] as const) {
    it(`F4: a second ${entry} click wins during an editor handoff load`, async () => {
      const fx = fixture(), held = barrier();
      fx.modes.setMode('editor');
      fx.beforeLoad.run = async id => { if (id === 'A') await held.pause(); };
      const first = fx[entry]('A', 'editor');
      await held.entered;
      try {
        expect(fx.modes.isSwitchLocked).toBe(false);
        expect(await fx[entry]('B', 'hmi')).toBe('opened');
        expect(fx.document()).toBe('B');
      } finally { held.release(); }
      expect(await first).toBe('superseded');
      expect(fx.document()).toBe('B');
      expect(fx.modes.activeMode).toBe('hmi');
      expect(pending.value).toBeNull();
      expect(fx.messages).toEqual([]);
    });

    it(`F4: a second ${entry} click stays refused during a dirty dialog`, async () => {
      const fx = fixture(), held = barrier();
      fx.deps.confirmDiscardDirtyScene = async () => { await held.pause(); return false; };
      const first = fx[entry]('A', 'editor');
      await held.entered;
      const owner = currentOpenIntent();
      try {
        expect(await fx[entry]('B', 'hmi')).toBe(entry === 'recent' ? 'busy' : undefined);
        expect(currentOpenIntent()).toBe(owner);
        expect(dashboardOpenContext('C', { isSwitchLocked: false }, true)).toBeUndefined();
        expect(currentOpenIntent()).toBe(owner);
        expect(fx.loads).toEqual([]);
      } finally { held.release(); }
      expect(await first).toBe('dirty-cancelled');
      expect(fx.modes.isSwitchLocked).toBe(false);
    });
  }

  it.each([false, true])('F1: editor re-entry waits for a newer dirty dialog (accepted: %s)', async accepted => {
    const fx = fixture(), load = barrier(), dialog = barrier();
    fx.modes.setMode('editor');
    fx.editorAssets.length = 0;
    const openScene = vi.spyOn(fx.store, 'openScene');
    fx.beforeLoad.run = async id => { if (id === 'A') await load.pause(); };
    const first = fx.recent('A', 'editor');
    await load.entered;
    fx.deps.confirmDiscardDirtyScene = async () => { await dialog.pause(); return accepted; };
    const second = fx.dashboard('B', 'planner');
    await dialog.entered;
    try {
      load.release();
      await openScene.mock.results[0].value;
      expect(fx.document()).toBe('A');
      expect(fx.modes.isSwitchLocked).toBe(true);
      expect(fx.modes.activeMode).toBe('hmi');
      expect(fx.editorAssets).toEqual([]);
    } finally { dialog.release(); }
    expect(await second).toBe(accepted ? 'opened' : 'dirty-cancelled');
    expect(await first).toBe(accepted ? 'superseded' : 'opened');
    expect(fx.document()).toBe(accepted ? 'B' : 'A');
    expect(fx.modes.activeMode).toBe(accepted ? 'planner' : 'editor');
    expect(fx.editorAssets).toEqual(accepted ? [] : ['A']);
    expect(pending.value).toBeNull();
  });

  it('F2: a dashboard row superseding a recent releases the recents busy state', async () => {
    const fx = fixture(), held = barrier();
    fx.beforeLoad.run = async id => { if (id === 'A') await held.pause(); };
    let first!: Promise<OpenRecentResult>;
    runDashboardOpenChain(request => {
      first = fx.recent('A', 'hmi', request);
      return first;
    }, undefined, 'A', fx, value => fx.busy.push(value), value => fx.messages.push(value));
    await held.entered;
    try {
      expect(fx.busy).toEqual([true]);
      // The row's trySwitch commits directly, outside runDashboardOpenChain.
      const row = prepareOpen('document', 'B').commit();
      expect(await openDocumentAsWorkingScene(fx, fx.store, documents, 'B', undefined, undefined, row)).toBe(true);
    } finally { held.release(); }
    expect(await first).toBe('superseded');
    expect(fx.document()).toBe('B');
    expect(fx.busy).toEqual([true, false]);
  });

  it('a cancelled click during a handoff leaves the committed open in charge', async () => {
    const fx = fixture(), held = barrier();
    fx.beforeLoad.run = async id => { if (id === 'A') await held.pause(); };
    const first = fx.recent('A', 'editor');
    await held.entered;
    const owner = currentOpenIntent();
    try {
      fx.deps.confirmDiscardDirtyScene = async () => false;
      expect(await fx.dashboard('B', 'hmi')).toBe('dirty-cancelled');
      expect(currentOpenIntent()).toBe(owner);
    } finally { held.release(); }
    expect(await first).toBe('opened');
    expect(fx.editorAssets).toEqual(['A']);
  });

  it('D15: a newer preparation during deferred restoration keeps the editor parked', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.setMode('editor');
    fx.deps.currentProject = () => ({ id: 'old', backend: 'folder' });
    fx.deps.store.openProjectFolder = async () => false;
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const owner = currentOpenIntent();
    const first = fx.recent('A', 'editor');
    await held.entered;
    try { prepareOpen('document', 'B'); }
    finally { held.release(); }
    expect(await first).toBe('project-cancelled');
    expect(currentOpenIntent()).toBe(owner);
    expect(fx.modes.activeMode).toBe('hmi');
    expect(fx.loads).toEqual([]);
  });

  it('R2-4: a recent wins after exit guards while the real editor enter guard is held', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.setMode('editor');
    let exits = 0;
    fx.modes.registerExitGuard('hmi', () => { exits++; return true; });
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const first = fx.recent('A', 'editor');
    await held.entered;
    try {
      expect(exits).toBe(1);
      expect(fx.modes.isSwitchLocked).toBe(false);
      expect(await fx.recent('B', 'hmi')).toBe('opened');
    } finally { held.release(); }
    expect(await first).toBe('superseded');
    expect(fx.document()).toBe('B');
    expect(fx.modes.activeMode).toBe('hmi');
    expect(fx.commits.slice(-1)).toEqual(['hmi']);
  });

  it('F3: after supersession the editor button opens B without a stale pending A', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const first = fx.recent('A', 'editor');
    await held.entered;
    try {
      expect(pending.value).toMatchObject({ documentId: 'A' });
      expect(await fx.recent('B', 'hmi')).toBe('opened');
    } finally { held.release(); }
    expect(await first).toBe('superseded');
    expect(pending.value).toBeNull();
    expect(await fx.modes.requestMode('editor')).toBe(true);
    expect(fx.editorAssets).toEqual(['B']);
  });

  it('F3: a newer foreign pending entry survives withdrawal by the stale handoff', async () => {
    const fx = fixture(), held = barrier();
    fx.modes.registerEnterGuard('editor', async () => { await held.pause(); return true; });
    const first = fx.recent('A', 'editor');
    await held.entered;
    const foreign = pending.set(documentBase('C', 'C', 'C.glb'));
    documentOpenContext('foreign navigation');
    held.release();
    expect(await first).toBe('superseded');
    expect(pending.value).toBe(foreign);
  });

  it('F3: an editor entry refusal withdraws the handoff pending entry', async () => {
    const fx = fixture();
    fx.modes.registerEnterGuard('editor', () => false);
    expect(await fx.recent('A', 'editor')).toBe('vetoed-after-open');
    expect(pending.value).toBeNull();
  });

  it('F3: a throwing editor activation withdraws its own pending entry', async () => {
    const fx = fixture();
    const switchMode = fx.modes.switchMode.bind(fx.modes);
    vi.spyOn(fx.modes, 'switchMode').mockImplementation((id, context) => {
      if (id === 'editor') throw new Error('Editor activation failed');
      return switchMode(id, context);
    });
    await expect(fx.recent('A', 'editor')).rejects.toThrow('Editor activation failed');
    expect(pending.value).toBeNull();
  });

  it('F3: an undecided editor re-entry failure also withdraws its pending entry', async () => {
    const fx = fixture();
    fx.modes.setMode('editor');
    vi.spyOn(fx.modes, 'requestMode').mockRejectedValueOnce(new Error('Editor re-entry failed'));
    await expect(openDocumentAsWorkingScene({ modes: fx.modes }, {
      async openScene(id, opts) {
        if (!opts?.openContext) throw new Error('Missing opening context');
        assertOwns(opts.openContext);
        setOpenDocumentBase(sceneDocumentBase(id, id));
      },
    }, documents, 'A')).rejects.toThrow('Editor re-entry failed');
    expect(pending.value).toBeNull();
  });
});
