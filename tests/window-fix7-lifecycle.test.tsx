// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 7 — window openers follow the REAL plugin lifecycle.
 *
 *  - R1 / 10: the KPI trend window and the Agent tasks window leave `ui.panel.*`
 *    when the user switches their plugin off through the viewer's plugin host
 *    (`setPluginUserEnabled`), close, drop their subscriptions and stack
 *    entries, and come back on re-activation.
 *  - R2: the planner Align window's pending runtime load is an intent: a close
 *    or a release (leaving the planner, the plugin off — driven through the
 *    planner plugin's own mode and deactivation hooks since fix 9) while it
 *    loads leaves nothing installed and nothing open. Completion is observed
 *    through the open command's own result, never a sleep.
 *  - helper: `createWindowLifecycle` registers on activate, releases on
 *    deactivate and dispose, and its generation marks obsolete work.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { stackEntries } from '../src/core/hmi/window-stack';
import { createWindowLifecycle, requestWindow } from '../src/core/hmi/register-window';
import type { RVViewer } from '../src/core/rv-viewer';
import type { UISlotProps } from '../src/core/rv-ui-plugin';
import { SimulatedKpiPlugin } from '../src/plugins/simulated-kpi-plugin';
import { PromptTaskPlugin } from '../src/plugins/prompt-task-plugin';
import { PROMPT_TASK_UI_ID } from '../src/core/hmi/PromptTaskPanel';
import { ALIGN_WINDOW_ID } from '../src/plugins/layout-planner/library-window';
import { _resetAlignStateForTests, getAlignSnapshot } from '../src/plugins/layout-planner/align/align-state';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
import { createControllableCache, createGizmoRecorder, createMockViewer } from './_layout-planner-async-harness';

// The Align runtime chunk under control: held back until the test releases it.
const alignChunk = vi.hoisted(() => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  return { gate, release: () => release(), ensure: [] as unknown[] };
});
vi.mock('../src/plugins/layout-planner/align/align-pick', async () => {
  await alignChunk.gate;
  return {
    ensureAlignRuntime: (viewer: unknown) => { alignChunk.ensure.push(viewer); },
    isAlignRuntimeActive: () => alignChunk.ensure.length > 0,
  };
});

const commandViewer = { documentOpenId: 1, currentModelRoot: null, getPlugin: () => undefined } as unknown as RVViewer;
beforeAll(async () => {
  commandRegistry.attachViewer(commandViewer);
  await preloadWindowCommandsForTests();
});
afterAll(() => { commandRegistry.attachViewer(undefined); });

/** A viewer with the real plugin host (plan-435 harness) that can `use` UI plugins. */
function hostViewer() {
  resetModeStorage();
  const core = createCoreViewer();
  Object.assign(core.internals, {
    listeners: new Map(),
    _pluginContext: { forPlugin: () => ({}) },
    contextMenu: { register: vi.fn(), unregister: vi.fn(), openItems: vi.fn() },
  });
  core.modes.setMode('hmi');
  return core;
}

describe('createWindowLifecycle', () => {
  it('registers on activate, releases on deactivate, re-registers idempotently; the generation marks obsolete work', () => {
    const released: number[] = [];
    let n = 0;
    const life = createWindowLifecycle(() => { const id = ++n; return [() => released.push(id), () => released.push(-id)]; });
    expect(life.active).toBe(false);
    life.activate();
    const gen = life.generation;
    expect(life.isCurrent(gen)).toBe(true);
    life.activate(); // a second activation releases the first registration first
    expect(released).toEqual([-1, 1]);
    expect(life.isCurrent(gen)).toBe(false);
    life.deactivate();
    expect(released).toEqual([-1, 1, -2, 2]);
    expect(life.active).toBe(false);
    life.deactivate(); // idempotent
    expect(released).toHaveLength(4);
  });
});

describe('KPI trend window follows a real plugin disable / enable (Codex R1, 10)', () => {
  afterEach(() => { cleanup(); });
  const KPIS = [
    { label: 'OEE', base: 95, amplitude: 0.4, period: 40, unit: '%', decimals: 1, seed: 1 },
    { label: 'Output', base: 45, amplitude: 2, period: 30, unit: 'pcs/h', seed: 2 },
  ];
  const chip = (label: string) => document.querySelector<HTMLButtonElement>(`[data-simulated-kpi-chip="${label}"] button`)!;
  const windowEntries = () => stackEntries().filter((e) => e.id.startsWith('floating:fix7-kpis-chart:'));

  it('leaves ui.panel.*, closes, drops its subscriptions and stack entry; returns on enable; goes on dispose', () => {
    const { viewer } = hostViewer();
    const plugin = new SimulatedKpiPlugin({ id: 'fix7-kpis', kpis: KPIS });
    viewer.use(plugin);
    const panelId = 'fix7-kpis-chart';
    const listeners = () => (plugin.chartStore as unknown as { listeners: Set<unknown> }).listeners.size;
    const comps = plugin.slots.map((s) => s.component as ComponentType<UISlotProps>);
    render(<div>{comps.map((C, i) => <C key={i} {...({} as UISlotProps)} />)}</div>);

    expect(panelOpeners.get(panelId)).toMatchObject({ kind: 'context', title: 'KPI trend' });
    fireEvent.click(chip('OEE'));
    expect(screen.getByRole('dialog', { name: 'OEE trend' })).toBeTruthy();
    expect(windowEntries()).toHaveLength(1);
    const subscribed = listeners();

    act(() => { viewer.setPluginUserEnabled(plugin.id, false); });
    expect(panelOpeners.has(panelId)).toBe(false);
    expect(plugin.chartStore.get()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(windowEntries()).toEqual([]);
    // Both chips' toggles let go of the released opener's subscription.
    expect(listeners()).toBe(subscribed - KPIS.length);
    expect(chip('OEE').getAttribute('aria-pressed')).toBe('false');

    act(() => { viewer.setPluginUserEnabled(plugin.id, true); });
    expect(panelOpeners.get(panelId)).toMatchObject({ kind: 'context' });
    expect(listeners()).toBe(subscribed);
    fireEvent.click(chip('Output'));
    expect(screen.getByRole('dialog', { name: 'Output trend' })).toBeTruthy();

    act(() => { plugin.dispose(); });
    expect(panelOpeners.has(panelId)).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(windowEntries()).toEqual([]);
  });
});

describe('Agent tasks window follows a real plugin disable / enable (Codex R1)', () => {
  it('leaves ui.panel.* and closes on disable, returns closed on enable, goes on dispose', async () => {
    const { viewer } = hostViewer();
    const plugin = new PromptTaskPlugin();
    viewer.use(plugin);
    expect(panelOpeners.get(PROMPT_TASK_UI_ID)).toMatchObject({ kind: 'tool', title: 'Agent tasks' });
    expect(await requestWindow('open', PROMPT_TASK_UI_ID)).toMatchObject({ ok: true });
    expect(panelOpeners.get(PROMPT_TASK_UI_ID)!.isOpen!()).toBe(true);

    viewer.setPluginUserEnabled(plugin.id, false);
    expect(panelOpeners.has(PROMPT_TASK_UI_ID)).toBe(false);
    expect(await requestWindow('open', PROMPT_TASK_UI_ID)).toMatchObject({ ok: false });

    viewer.setPluginUserEnabled(plugin.id, true);
    expect(panelOpeners.get(PROMPT_TASK_UI_ID)!.isOpen!()).toBe(false); // the disable closed it
    plugin.dispose();
    expect(panelOpeners.has(PROMPT_TASK_UI_ID)).toBe(false);
  });
});

describe('Align: a pending runtime load is an intent (Codex R2)', () => {
  afterEach(() => { _resetAlignStateForTests(); });

  // plan-2578 fix 9 (Codex 10): driven through the planner's PRODUCTION owner of the Align
  // registration — LayoutPlannerPlugin's mode hooks (`onModeActivate` / `onModeDeactivate`, what
  // the ModeManager calls) and its `onDeactivate` (what the plugin host calls on a user disable) —
  // instead of releasing the registration by hand.
  it('close, leaving the planner and the plugin switch-off while loading: nothing installed or open; re-entry opens', async () => {
    const { plugin, viewer } = plannerWithoutModel();
    plugin.onModeActivate('planner', viewer as never);
    try {
      expect(panelOpeners.get(ALIGN_WINDOW_ID)).toMatchObject({ kind: 'tool', title: 'Align' });
      // Opened while the chunk is on its way (held): the window counts as open (the toggle shows it).
      const first = requestWindow('open', ALIGN_WINDOW_ID);
      expect(panelOpeners.get(ALIGN_WINDOW_ID)!.isOpen!()).toBe(true);
      // Closed while loading.
      expect(await requestWindow('close', ALIGN_WINDOW_ID)).toMatchObject({ ok: true });
      expect(panelOpeners.get(ALIGN_WINDOW_ID)!.isOpen!()).toBe(false);

      // Opened again, then the planner mode is left (ModeManager → onModeDeactivate).
      const second = requestWindow('open', ALIGN_WINDOW_ID);
      plugin.onModeDeactivate('hmi', viewer as never);
      expect(panelOpeners.has(ALIGN_WINDOW_ID)).toBe(false);

      // Planner entered again, opened again, then the user switches the plugin off (host → onDeactivate).
      plugin.onModeActivate('planner', viewer as never);
      const third = requestWindow('open', ALIGN_WINDOW_ID);
      expect(panelOpeners.get(ALIGN_WINDOW_ID)!.isOpen!()).toBe(true);
      plugin.onDeactivate(viewer as never);
      expect(panelOpeners.has(ALIGN_WINDOW_ID)).toBe(false);

      // The chunk arrives; every completion is obsolete (observed through its own result).
      alignChunk.release();
      for (const pending of [first, second, third]) {
        expect(await pending).toMatchObject({ ok: false, reason: 'The Align window was closed while it loaded' });
      }
      expect(alignChunk.ensure).toEqual([]);
      expect(getAlignSnapshot().open).toBe(false);

      // Re-enabled and the planner entered again: a real open installs and opens.
      plugin.onModeActivate('planner', viewer as never);
      expect(await requestWindow('open', ALIGN_WINDOW_ID)).toMatchObject({ ok: true });
      expect(alignChunk.ensure).toEqual([viewer]);
      expect(getAlignSnapshot().open).toBe(true);
      // Leaving the planner closes it and takes it out of ui.panel.*.
      plugin.onModeDeactivate('hmi', viewer as never);
      expect(getAlignSnapshot().open).toBe(false);
      expect(panelOpeners.has(ALIGN_WINDOW_ID)).toBe(false);
    } finally {
      if (panelOpeners.has(ALIGN_WINDOW_ID)) plugin.onModeDeactivate('hmi', viewer as never);
    }
  });
});

/** The planner on the shared layout-planner mock viewer (as layout-planner-attach-on-activate). */
function plannerWithoutModel() {
  localStorage.removeItem('rv-layout-autosave');
  const viewer = createMockViewer(createGizmoRecorder());
  // `setActive(true)` (run by onModeActivate) swaps the raycast allow filter.
  const rm = viewer.raycastManager as typeof viewer.raycastManager & {
    getAllowFilter: ReturnType<typeof vi.fn>;
    setAllowFilter: ReturnType<typeof vi.fn>;
  };
  rm.getAllowFilter = vi.fn(() => null);
  rm.setAllowFilter = vi.fn();
  const plugin = new LayoutPlannerPlugin();
  plugin.placements.setModelCache(createControllableCache().cache);
  return { plugin, viewer };
}
