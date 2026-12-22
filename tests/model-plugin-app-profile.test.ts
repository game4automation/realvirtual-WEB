// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D5/D8/D13 — the ModelPluginManager carries a module's `appProfile` independently of the
 * (suppressible) plugin registration. It follows the DOCUMENT: kept through a rebuild of the same
 * document, released on another document, no module, a share, a load failure, a close, a failed
 * registration (with rollback) and dispose. The mode pin enters after scene readiness and never
 * blocks the load.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelPluginManager, type ModelPluginModule } from '../src/core/rv-model-plugin-manager';
import { appProfileVersion, hasAppProfile, isUiHidden, _resetAppProfileForTest, type AppProfile } from '../src/core/rv-app-profile';
import { setContext, _resetStore } from '../src/core/hmi/ui-context-store';
import { clearAllProblems, getProblem } from '../src/core/hmi/problems-store';
import type { ModeLockHandle } from '../src/core/rv-mode-manager';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { welcomeAutoOpenAllowed } from '../src/core/hmi/welcome-modal-store';

const REF = 'plugins/index.ts';
const PATH = '../../../realvirtual-WebViewer-Private~/projects/Planner/plugins/index.ts';
const OTHER = '../../../realvirtual-WebViewer-Private~/projects/Other/plugins/index.ts';
const PROFILE: AppProfile = { lockMode: 'editor', hiddenUi: ['mode-switcher'] };

interface Spy extends ModelPluginModule { registered: number; unregistered: number }
function moduleWith(extra: Partial<ModelPluginModule> = {}): Spy {
  const mod: Spy = {
    registered: 0, unregistered: 0,
    registerModelPlugins: () => { mod.registered++; },
    unregisterModelPlugins: () => { mod.unregistered++; },
    ...extra,
  };
  return mod;
}

function fakeViewer(options: { ready?: Promise<void>; lock?: (mode: string) => ModeLockHandle | false } = {}) {
  const handles: ModeLockHandle[] = [];
  const modes = {
    lastRefusal: 'Mode entry was refused.' as string | null,
    lock: vi.fn(async (_mode: string, opts: { acquired?: (h: ModeLockHandle) => void }) => {
      const outcome = options.lock ? options.lock(_mode) : { lockId: Symbol('app') };
      if (outcome) { handles.push(outcome); opts.acquired?.(outcome); }
      return outcome;
    }),
    unlock: vi.fn(),
  };
  const viewer = {
    pendingModelUrl: null, projectAssetsPath: import.meta.env.BASE_URL, modes,
    whenSceneReady: () => options.ready ?? Promise.resolve(),
    withDefaultOrigin: (_origin: string, fn: () => void) => fn(),
  } as unknown as RVViewer;
  return { viewer, modes, handles };
}

function manager(mod: ModelPluginModule, path = PATH) {
  return new ModelPluginManager({ importers: { [path]: async () => mod }, scriptRefProvider: () => REF });
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => { clearAllProblems(); });
afterEach(() => { _resetAppProfileForTest(); setContext('planner', false); _resetStore(); });

describe('applying the profile', () => {
  it('applies it although planner suppression keeps the plugins unregistered', async () => {
    setContext('planner', true);
    const mod = moduleWith({ appProfile: PROFILE });
    const mgr = manager(mod);
    await mgr.onModelLoading('/models/a.glb', fakeViewer().viewer);
    expect(mod.registered).toBe(0);
    expect(hasAppProfile()).toBe(true);
    expect(isUiHidden('mode-switcher')).toBe(true);
  });

  it('a module without appProfile changes nothing', async () => {
    const mod = moduleWith();
    const fixture = fakeViewer();
    await manager(mod).onModelLoading('/models/a.glb', fixture.viewer);
    expect(mod.registered).toBe(1);
    expect(hasAppProfile()).toBe(false);
    expect(fixture.modes.lock).not.toHaveBeenCalled();
  });
});

describe('the mode pin', () => {
  it('is entered after scene readiness and never awaited by the load', async () => {
    let ready!: () => void;
    const fixture = fakeViewer({ ready: new Promise<void>((resolve) => { ready = resolve; }) });
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    expect(fixture.modes.lock).not.toHaveBeenCalled();
    ready();
    await settle();
    expect(fixture.modes.lock).toHaveBeenCalledWith('editor', expect.objectContaining({ source: 'app' }));
  });

  it('does not enter the mode when the profile was released before the scene was ready', async () => {
    let ready!: () => void;
    const fixture = fakeViewer({ ready: new Promise<void>((resolve) => { ready = resolve; }) });
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    mgr.releaseAppProfile();
    ready();
    await settle();
    expect(fixture.modes.lock).not.toHaveBeenCalled();
  });

  it('is released by its own handle', async () => {
    const fixture = fakeViewer();
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    mgr.releaseAppProfile();
    expect(fixture.modes.unlock).toHaveBeenCalledWith(fixture.handles[0]);
  });

  it('says so in the Problems window when another lock wins, and then holds no handle', async () => {
    const fixture = fakeViewer({ lock: () => false });
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    expect(getProblem('app-profile-mode-lock')).toMatchObject({ severity: 'warning', detail: 'Mode entry was refused.' });
    mgr.releaseAppProfile();
    expect(fixture.modes.unlock).not.toHaveBeenCalled();
  });
});

describe('same document versus another document', () => {
  it('keeps the profile and the mode pin through a rebuild of the same document', async () => {
    const mod = moduleWith({ appProfile: PROFILE });
    const fixture = fakeViewer();
    const mgr = manager(mod);
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    const version = appProfileVersion();
    await mgr.onModelLoading('/models/a.glb', fixture.viewer); // test run / restore
    await settle();
    expect(appProfileVersion()).toBe(version);
    expect(fixture.modes.lock).toHaveBeenCalledTimes(1);
    expect(fixture.modes.unlock).not.toHaveBeenCalled();
    expect(hasAppProfile()).toBe(true);
  });

  it('releases and re-applies for another document', async () => {
    const fixture = fakeViewer();
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    await mgr.onModelLoading('/models/b.glb', fixture.viewer);
    await settle();
    expect(fixture.modes.unlock).toHaveBeenCalledWith(fixture.handles[0]);
    expect(fixture.modes.lock).toHaveBeenCalledTimes(2);
    expect(hasAppProfile()).toBe(true);
  });

  it('releases when the next document resolves to a module without profile', async () => {
    const withProfile = moduleWith({ appProfile: PROFILE }), plain = moduleWith();
    const mgr = new ModelPluginManager({
      importers: { [PATH]: async () => withProfile, [OTHER]: async () => plain },
      scriptRefProvider: ({ modelName }) => modelName === 'a' ? REF : 'plugins/none.ts',
      projectFolderProvider: ({ modelName }) => modelName === 'a' ? 'Planner' : 'Other',
    });
    const viewer = fakeViewer().viewer;
    await mgr.onModelLoading('/models/a.glb', viewer);
    expect(hasAppProfile()).toBe(true);
    await mgr.onModelLoading('/models/b.glb', viewer);
    expect(hasAppProfile()).toBe(false);
  });

  it('releases when no module is found for the document', async () => {
    const mgr = new ModelPluginManager({ importers: { [PATH]: async () => moduleWith({ appProfile: PROFILE }) }, scriptRefProvider: ({ modelName }) => modelName === 'a' ? REF : null });
    const viewer = fakeViewer().viewer;
    await mgr.onModelLoading('/models/a.glb', viewer);
    expect(hasAppProfile()).toBe(true);
    await mgr.onModelLoading('/models/unbound.glb', viewer);
    expect(hasAppProfile()).toBe(false);
  });

  it('a share load never holds a profile', async () => {
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    const viewer = fakeViewer().viewer;
    await mgr.onModelLoading('/models/a.glb', viewer);
    await mgr.onModelLoading('/models/shared.glb', viewer, undefined, () => true, true);
    expect(hasAppProfile()).toBe(false);
  });
});

describe('release cases', () => {
  it('release is idempotent (close without a following load, failed load)', async () => {
    const fixture = fakeViewer();
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fixture.viewer);
    await settle();
    mgr.releaseAppProfile();
    mgr.releaseAppProfile();
    expect(hasAppProfile()).toBe(false);
    expect(fixture.modes.unlock).toHaveBeenCalledTimes(1);
  });

  it('dispose releases the profile', async () => {
    const mgr = manager(moduleWith({ appProfile: PROFILE }));
    await mgr.onModelLoading('/models/a.glb', fakeViewer().viewer);
    mgr.dispose();
    expect(hasAppProfile()).toBe(false);
  });

  it('a failing registration rolls back: unregister runs and the profile is released', async () => {
    const mod = moduleWith({ appProfile: PROFILE });
    mod.registerModelPlugins = () => { throw new Error('boom'); };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mgr = manager(mod);
    await mgr.onModelLoading('/models/a.glb', fakeViewer().viewer);
    expect(mod.unregistered).toBe(1);
    expect(hasAppProfile()).toBe(false);
    quiet.mockRestore();
  });

  it('a profile that cannot be applied leaves nothing behind', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = moduleWith({ appProfile: { lockMode: 'editor' } });
    const second = moduleWith({ appProfile: { lockMode: 'hmi' } });
    const viewer = fakeViewer().viewer;
    await manager(first).onModelLoading('/models/a.glb', viewer);
    await new ModelPluginManager({ importers: { [OTHER]: async () => second }, scriptRefProvider: () => REF, projectFolderProvider: () => 'Other' })
      .onModelLoading('/models/b.glb', viewer);
    expect(second.registered).toBe(0);
    quiet.mockRestore();
  });
});

describe('the start window opens once after the scene is ready (D19)', () => {
  const START: AppProfile = { startWindow: { panelId: 'app-info' }, commands: { allow: ['ui.panel.*'], reason: 'no' } };
  const opened: boolean[] = [];
  let offOpener: (() => void) | undefined;
  beforeEach(() => {
    opened.length = 0;
    localStorage.removeItem('rv-welcome-dismissed');
    offOpener = registerPanelOpener('app-info', { title: 'App info', kind: 'tool', setOpen: (open) => { opened.push(open); } });
    ensureUiPanelCommandsRegistered(commandRegistry);
  });
  afterEach(() => { offOpener?.(); localStorage.removeItem('rv-welcome-dismissed'); });

  it('opens under the conditions of the Welcome window it replaces, and marks the window as seen', async () => {
    const viewer = fakeViewer().viewer;
    commandRegistry.attachViewer(viewer);
    const allowed = welcomeAutoOpenAllowed(); // before the run: opening marks the window as seen
    await manager(moduleWith({ appProfile: START })).onModelLoading('/models/a.glb', viewer);
    for (let i = 0; i < 100 && allowed && opened.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await settle();
    expect(opened).toEqual(allowed ? [true] : []);
    expect(localStorage.getItem('rv-welcome-dismissed')).toBe(allowed ? '1' : null);
    commandRegistry.attachViewer(undefined);
  });

  it('does not open for a browser that dismissed the Welcome window, nor again for a rebuild of the document', async () => {
    const viewer = fakeViewer().viewer;
    commandRegistry.attachViewer(viewer);
    localStorage.setItem('rv-welcome-dismissed', '1');
    const mgr = manager(moduleWith({ appProfile: START }));
    await mgr.onModelLoading('/models/a.glb', viewer);
    await settle(); await settle();
    expect(opened).toEqual([]);
    localStorage.removeItem('rv-welcome-dismissed');
    await mgr.onModelLoading('/models/a.glb', viewer); // same document, same profile: kept, no second opening
    await settle(); await settle();
    expect(opened).toEqual([]);
    commandRegistry.attachViewer(undefined);
  });

  it('does not open when the profile was released before the scene was ready', async () => {
    let ready!: () => void;
    const viewer = fakeViewer({ ready: new Promise<void>((resolve) => { ready = resolve; }) }).viewer;
    commandRegistry.attachViewer(viewer);
    const mgr = manager(moduleWith({ appProfile: START }));
    await mgr.onModelLoading('/models/a.glb', viewer);
    mgr.releaseAppProfile();
    ready();
    await settle(); await settle();
    expect(opened).toEqual([]);
    commandRegistry.attachViewer(undefined);
  });
});
