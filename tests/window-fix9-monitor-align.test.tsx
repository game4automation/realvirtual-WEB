// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 9.
 *
 *  - R1 (plugins 4): releasing the Drive / Sensor monitor registration ends the
 *    viewer state the monitor opened (drive isolation, sensor highlight, the
 *    exclusive hover mode), not only the opener — through a REAL plugin
 *    disable of the demo HMI with the monitors open. The registration is shared
 *    (demo HMI and customer project HMIs): only the LAST release ends
 *    it, and a release never ends a chart mode that is not its monitor's.
 *  - N8: a rejected Align runtime load or a throwing install does not leave
 *    the Align window "open" (pending) — the next open loads again.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { requestWindow } from '../src/core/hmi/register-window';
import type { RVViewer } from '../src/core/rv-viewer';
import { DemoHMIPlugin } from '../src/plugins/demo/demo-hmi-plugin';
import { DRIVE_CHART_WINDOW, registerDriveChartWindow } from '../src/plugins/demo/DriveChartOverlay';
import { SENSOR_CHART_WINDOW } from '../src/plugins/demo/SensorChartOverlay';
import { ALIGN_WINDOW_ID, registerAlignWindow } from '../src/plugins/layout-planner/library-window';
import { _resetAlignStateForTests, getAlignSnapshot } from '../src/plugins/layout-planner/align/align-state';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const commandViewer = { documentOpenId: 1, currentModelRoot: null, getPlugin: () => undefined } as unknown as RVViewer;
beforeAll(async () => {
  commandRegistry.attachViewer(commandViewer);
  await preloadWindowCommandsForTests();
});
afterAll(() => { commandRegistry.attachViewer(undefined); });

/**
 * A viewer with the real plugin host (plan-435 harness) and the REAL chart
 * toggles of `RVViewer` (`toggleDriveChart` / `toggleSensorChart`); only the
 * scene services they call are spies.
 */
function chartViewer() {
  resetModeStorage();
  const core = createCoreViewer();
  const stubs = {
    autoFilters: { isolate: vi.fn(), showAll: vi.fn() },
    highlighter: { highlightMultiple: vi.fn(), clear: vi.fn() },
    setExclusiveHoverMode: vi.fn(),
  };
  Object.assign(core.internals, {
    listeners: new Map(),
    _pluginContext: { forPlugin: () => ({}) },
    contextMenu: { register: () => {}, unregister: () => {}, openItems: () => {} },
    _activeChart: null,
    markShadowsDirty: vi.fn(),
    fitToNodes: vi.fn(),
    transportManager: { sensors: [{ node: {} }] },
    ...stubs,
  });
  // The viewer's own emitter, so `drive-chart-toggle` / `sensor-chart-toggle` reach the openers.
  delete (core.internals as { emit?: unknown }).emit;
  core.modes.setMode('hmi');
  return { ...core, ...stubs };
}

describe('Drive and Sensor monitors: the release ends their viewer state (fix 9, R1)', () => {
  it('a real demo HMI disable with the Drive monitor open ends drive isolation; with the Sensor monitor open, the highlight', async () => {
    const { viewer, autoFilters, highlighter, setExclusiveHoverMode } = chartViewer();
    const plugin = new DemoHMIPlugin();
    viewer.use(plugin);
    try {
      expect(await requestWindow('open', DRIVE_CHART_WINDOW)).toMatchObject({ ok: true });
      expect(viewer.driveChartOpen).toBe(true);
      expect(autoFilters.isolate).toHaveBeenCalledTimes(1);

      viewer.setPluginUserEnabled(plugin.id, false);
      expect(panelOpeners.has(DRIVE_CHART_WINDOW)).toBe(false);
      expect(viewer.driveChartOpen).toBe(false);
      expect(autoFilters.showAll).toHaveBeenCalledTimes(1);
      expect(setExclusiveHoverMode).toHaveBeenLastCalledWith(null);

      viewer.setPluginUserEnabled(plugin.id, true);
      expect(panelOpeners.get(SENSOR_CHART_WINDOW)).toMatchObject({ kind: 'tool' });
      expect(await requestWindow('open', SENSOR_CHART_WINDOW)).toMatchObject({ ok: true });
      expect(viewer.sensorChartOpen).toBe(true);
      expect(highlighter.highlightMultiple).toHaveBeenCalledTimes(1);

      viewer.setPluginUserEnabled(plugin.id, false);
      expect(panelOpeners.has(SENSOR_CHART_WINDOW)).toBe(false);
      expect(viewer.sensorChartOpen).toBe(false);
      expect(highlighter.clear).toHaveBeenCalledTimes(1);
      expect(setExclusiveHoverMode).toHaveBeenLastCalledWith(null);
      // The drive monitor was not open: its release left the drive filters alone.
      expect(autoFilters.showAll).toHaveBeenCalledTimes(1);
    } finally {
      plugin.dispose();
    }
  });

  it('shared: the monitor stays while another feature holds it; the last release ends it', async () => {
    const { viewer, autoFilters } = chartViewer();
    const plugin = new DemoHMIPlugin();
    viewer.use(plugin);
    // A second feature showing the Drive monitor (as a customer project HMI does).
    let offProject: (() => void) | null = registerDriveChartWindow(viewer);
    try {
      expect(await requestWindow('open', DRIVE_CHART_WINDOW)).toMatchObject({ ok: true });
      viewer.setPluginUserEnabled(plugin.id, false);
      // Still held by the project HMI: registered and open, nothing torn down.
      expect(panelOpeners.get(DRIVE_CHART_WINDOW)).toMatchObject({ kind: 'tool' });
      expect(viewer.driveChartOpen).toBe(true);
      expect(autoFilters.showAll).not.toHaveBeenCalled();

      offProject(); offProject(); // idempotent
      offProject = null;
      expect(panelOpeners.has(DRIVE_CHART_WINDOW)).toBe(false);
      expect(viewer.driveChartOpen).toBe(false);
      expect(autoFilters.showAll).toHaveBeenCalledTimes(1);
    } finally {
      offProject?.();
      plugin.dispose();
    }
  });

  it('a release never ends a chart mode that is not its monitor (current-state guard)', () => {
    const { viewer, highlighter, autoFilters } = chartViewer();
    const off = registerDriveChartWindow(viewer);
    viewer.toggleSensorChart(true);
    expect(viewer.sensorChartOpen).toBe(true);
    off();
    expect(panelOpeners.has(DRIVE_CHART_WINDOW)).toBe(false);
    expect(viewer.sensorChartOpen).toBe(true);
    expect(highlighter.clear).not.toHaveBeenCalled();
    expect(autoFilters.showAll).not.toHaveBeenCalled();
    viewer.toggleSensorChart(false);
  });
});

describe('Align: a failed load or install ends the pending open (fix 9, N8)', () => {
  afterEach(() => { _resetAlignStateForTests(); });

  it('a rejected chunk and a throwing install leave the window closed; the next open loads again and opens', async () => {
    const viewer = { id: 'planner-viewer' } as unknown as RVViewer;
    const installed: unknown[] = [];
    let mode: 'reject' | 'throw' | 'ok' = 'reject';
    const loadRuntime = vi.fn(async () => {
      if (mode === 'reject') throw new Error('chunk failed to load (test)');
      return {
        ensureAlignRuntime: (v: RVViewer) => {
          if (mode === 'throw') throw new Error('install failed (test)');
          installed.push(v);
        },
      };
    });
    const off = registerAlignWindow(viewer, loadRuntime);
    const isOpen = () => panelOpeners.get(ALIGN_WINDOW_ID)!.isOpen!();
    try {
      // Rejected load: refused, not pending, nothing installed or open.
      expect(await requestWindow('open', ALIGN_WINDOW_ID)).toMatchObject({ ok: false });
      expect(isOpen()).toBe(false);
      expect(getAlignSnapshot().open).toBe(false);

      // Retry, the install throws: refused, not pending.
      mode = 'throw';
      expect(await requestWindow('open', ALIGN_WINDOW_ID)).toMatchObject({ ok: false });
      expect(isOpen()).toBe(false);
      expect(installed).toEqual([]);

      // Retry, both work: the window opens.
      mode = 'ok';
      expect(await requestWindow('open', ALIGN_WINDOW_ID)).toMatchObject({ ok: true });
      expect(loadRuntime).toHaveBeenCalledTimes(3);
      expect(installed).toEqual([viewer]);
      expect(isOpen()).toBe(true);
      expect(getAlignSnapshot().open).toBe(true);
    } finally {
      off();
    }
    expect(getAlignSnapshot().open).toBe(false);
  });
});
