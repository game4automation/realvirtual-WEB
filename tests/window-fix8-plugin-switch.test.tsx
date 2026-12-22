// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 8 — window openers of plugins WITHOUT `onDeactivate`
 * follow the user's plugin switch (fix-7 deviation 1, plugins 4, ui-surfaces 6).
 *
 * The kiosk tour and the planning parameters cannot declare `onDeactivate`: it
 * would replace the host's `onModelCleared` fallback their teardown relies on.
 * Their window openers follow the host's `plugins-changed` notification
 * instead (`WindowLifecycle.followPlugin`): a REAL `setPluginUserEnabled`
 * through the viewer's plugin host takes them out of `ui.panel.*` (closing what
 * they opened) and brings them back; dispose releases them for good.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { createWindowLifecycle, requestWindow } from '../src/core/hmi/register-window';
import type { RVViewer } from '../src/core/rv-viewer';
import { KioskPlugin } from '../src/plugins/kiosk-plugin';
import { DEMO_CHART_WINDOWS } from '../src/plugins/demo/demo-chart-windows';
import { PLANNING_WINDOW_ID, PlanningParametersPlugin } from '../src/plugins/planning-parameters';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const commandViewer = { documentOpenId: 1, currentModelRoot: null, getPlugin: () => undefined } as unknown as RVViewer;
beforeAll(async () => {
  commandRegistry.attachViewer(commandViewer);
  await preloadWindowCommandsForTests();
});
afterAll(() => { commandRegistry.attachViewer(undefined); });

/**
 * A viewer with the real plugin host (plan-435 harness) whose events reach
 * their listeners: the harness spies on `emit`; dropping the spy restores the
 * viewer's own emitter, so `plugins-changed` is delivered as in the app.
 */
function hostViewer() {
  resetModeStorage();
  const core = createCoreViewer();
  Object.assign(core.internals, {
    listeners: new Map(),
    _pluginContext: { forPlugin: () => ({}) },
    contextMenu: { register: () => {}, unregister: () => {}, openItems: () => {} },
  });
  delete (core.internals as { emit?: unknown }).emit;
  core.modes.setMode('hmi');
  return core;
}

describe('WindowLifecycle.followPlugin', () => {
  it('deactivates on user-disabled, activates on user-enabled, ignores other plugins; the unsubscribe stops it', () => {
    const listeners = new Set<(e: { kind: string; id: string }) => void>();
    const viewer = { on: (_event: string, fn: (e: { kind: string; id: string }) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } };
    const emit = (kind: string, id: string) => { for (const fn of [...listeners]) fn({ kind, id }); };
    let registered = 0;
    const life = createWindowLifecycle(() => { registered++; return () => { registered--; }; });
    life.activate();
    const off = life.followPlugin(viewer as unknown as RVViewer, 'p');
    // Another plugin's notifications change nothing (`disabled` of THIS plugin is
    // a participation change since fix 11 — see the next test).
    emit('user-disabled', 'other');
    emit('disabled', 'other');
    emit('removed', 'other');
    expect(registered).toBe(1);
    emit('user-disabled', 'p');
    expect(registered).toBe(0);
    expect(life.active).toBe(false);
    emit('user-enabled', 'p');
    expect(registered).toBe(1);
    expect(life.active).toBe(true);
    off();
    expect(listeners.size).toBe(0);
    emit('user-disabled', 'p');
    expect(registered).toBe(1);
    life.deactivate();
    expect(registered).toBe(0);
  });

  it('follows participation (plan-2578 fix 11): a mode leave (`disabled`) and `removed` release, `enabled` restores only while the plugin participates', () => {
    const listeners = new Set<(e: { kind: string; id: string }) => void>();
    const state = { disabled: false, userDisabled: false };
    const viewer = {
      on: (_event: string, fn: (e: { kind: string; id: string }) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
      isPluginDisabled: () => state.disabled,
      isPluginUserDisabled: () => state.userDisabled,
    };
    const emit = (kind: string, id = 'p') => { for (const fn of [...listeners]) fn({ kind, id }); };
    let registered = 0;
    let registrations = 0;
    const life = createWindowLifecycle(() => { registered++; registrations++; return () => { registered--; }; });
    life.activate();
    const off = life.followPlugin(viewer as unknown as RVViewer, 'p');
    // Leaving the plugin's mode.
    state.disabled = true; emit('disabled');
    expect([registered, life.active]).toEqual([0, false]);
    // A user enable outside its mode: the plugin is still disabled, nothing comes back.
    emit('user-enabled');
    expect(registered).toBe(0);
    // Entering its mode again; the host's `enabled` then `user-enabled` register ONCE.
    state.disabled = false; emit('enabled'); emit('user-enabled');
    expect([registered, registrations]).toEqual([1, 2]);
    // A user-disabled plugin does not come back through a mode entry.
    state.userDisabled = true; emit('user-disabled');
    emit('enabled');
    expect(registered).toBe(0);
    state.userDisabled = false; emit('user-enabled');
    expect(registered).toBe(1);
    // Removal releases; a re-registration brings it back while it participates.
    emit('removed');
    expect(registered).toBe(0);
    emit('registered');
    expect(registered).toBe(1);
    off();
    life.deactivate();
    expect(registered).toBe(0);
  });
});

describe('Kiosk demo-chart openers follow a real plugin disable / enable', () => {
  it('leave ui.panel.* and close on disable, return on enable, go on dispose', async () => {
    const { viewer } = hostViewer();
    const kiosk = new KioskPlugin();
    viewer.use(kiosk);
    const { panelId, flag } = DEMO_CHART_WINDOWS.oee;
    try {
      expect(panelOpeners.get(panelId)).toMatchObject({ kind: 'tool', title: 'OEE' });
      expect(await requestWindow('open', panelId)).toMatchObject({ ok: true });
      expect(flag.get()).toBe(true);

      viewer.setPluginUserEnabled(kiosk.id, false);
      for (const w of Object.values(DEMO_CHART_WINDOWS)) expect(panelOpeners.has(w.panelId)).toBe(false);
      expect(flag.get()).toBe(false);
      expect(await requestWindow('open', panelId)).toMatchObject({ ok: false });

      viewer.setPluginUserEnabled(kiosk.id, true);
      for (const w of Object.values(DEMO_CHART_WINDOWS)) expect(panelOpeners.get(w.panelId)).toMatchObject({ kind: 'tool' });
      expect(flag.get()).toBe(false); // the disable closed it
      expect(await requestWindow('open', panelId)).toMatchObject({ ok: true });
    } finally {
      kiosk.dispose();
    }
    expect(panelOpeners.has(panelId)).toBe(false);
    expect(flag.get()).toBe(false);
    // Disposed: a later switch of the same id brings nothing back.
    viewer.setPluginUserEnabled(kiosk.id, false);
    viewer.setPluginUserEnabled(kiosk.id, true);
    expect(panelOpeners.has(panelId)).toBe(false);
  });
});

describe('Planning window opener follows a real plugin disable / enable', () => {
  it('leaves ui.panel.* on disable, returns on enable, goes on dispose', () => {
    const { viewer } = hostViewer();
    const plugin = new PlanningParametersPlugin();
    viewer.use(plugin);
    try {
      expect(panelOpeners.get(PLANNING_WINDOW_ID)).toMatchObject({ kind: 'tool', title: 'Legacy planning', collapseInsteadOfClose: true });

      viewer.setPluginUserEnabled(plugin.id, false);
      expect(panelOpeners.has(PLANNING_WINDOW_ID)).toBe(false);

      viewer.setPluginUserEnabled(plugin.id, true);
      expect(panelOpeners.get(PLANNING_WINDOW_ID)).toMatchObject({ kind: 'tool', title: 'Legacy planning' });
    } finally {
      plugin.dispose();
    }
    expect(panelOpeners.has(PLANNING_WINDOW_ID)).toBe(false);
    viewer.setPluginUserEnabled(plugin.id, false);
    viewer.setPluginUserEnabled(plugin.id, true);
    expect(panelOpeners.has(PLANNING_WINDOW_ID)).toBe(false);
  });
});
