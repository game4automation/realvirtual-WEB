// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { ModeManager, computeModePluginSets, type ModeHost } from '../src/core/rv-mode-manager';
import { createMockViewer, flush, VIRTUAL_ENTRY } from './_layout-planner-async-harness';
import { createTestViewer } from './helpers/test-viewer';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  localStorage.removeItem('rv-active-mode');
  localStorage.removeItem('rv-layout-autosave');
});

function setup() {
  const pause = createTestViewer();
  const viewer = Object.assign(createMockViewer(), {
    on: pause.on.bind(pause),
    emit: pause.emit.bind(pause),
    setSimulationPaused: pause.setSimulationPaused.bind(pause),
  });
  Object.assign(viewer.raycastManager, {
    getAllowFilter: vi.fn(() => null),
    setAllowFilter: vi.fn(),
  });
  const plugin = new LayoutPlannerPlugin();
  const disabled = new Set<string>();
  const host: ModeHost = {
    viewer: viewer as unknown as ModeHost['viewer'],
    pluginsForMode: (from, to) => computeModePluginSets([plugin], id => disabled.has(id), from, to),
    enablePlugin: id => { disabled.delete(id); },
    disablePlugin: id => { disabled.add(id); },
    callPlugin: (p, method, ...args) => {
      const hook = (p as unknown as Record<string, (...args: unknown[]) => void>)[method];
      hook?.apply(p, args);
    },
    setContext: () => {},
    emit: (event, data) => { viewer.emit(event, data); },
  };
  const modes = new ModeManager(host);
  Object.assign(viewer, { modes });
  for (const id of ['hmi', 'viewer', 'des', 'commissioning', 'planner', 'editor']) {
    modes.register({ id, label: id, runtime: id === 'editor' ? 'detached' : 'simulation' });
  }
  const load = () => plugin.onModelLoaded({ scene: new Group() } as never, host.viewer);
  cleanups.push(() => plugin.dispose());
  return { plugin, viewer, pause, modes, load };
}

describe('planner entry stops the simulation with the user pause', () => {
  it.each(['hmi', 'viewer', 'des', 'commissioning', 'editor'])('enters from %s', from => {
    const { modes, pause, load } = setup();
    modes.setMode(from);
    load();
    expect(pause.isSimulationPaused).toBe(false);
    modes.setMode('planner');
    expect(modes.activeMode).toBe('planner');
    expect(pause.simulationPauseReasons).toEqual(['user']);
    expect(pause.isSimulationPaused).toBe(true);
  });

  it('boots directly into planner before a document load', () => {
    const { modes, pause } = setup();
    modes.setMode('planner');
    expect(pause.simulationPauseReasons).toEqual(['user']);
    expect(pause.isSimulationPaused).toBe(true);
  });

  it('allows Play in planner', () => {
    const { modes, pause } = setup();
    modes.setMode('planner');
    pause.setSimulationPaused('user', true);
    pause.setSimulationPaused('user', false);
    expect(pause.simulationPauseReasons).toEqual([]);
    expect(pause.isSimulationPaused).toBe(false);
  });

  it.each([true, false])('leaves planner for HMI without changing user pause %s', paused => {
    const { modes, pause } = setup();
    modes.setMode('planner');
    pause.setSimulationPaused('user', paused);
    modes.setMode('hmi');
    expect(pause.isSimulationPaused).toBe(paused);
    expect(pause.simulationPauseReasons).toEqual(paused ? ['user'] : []);
  });

  it('stops again on another document load after Play in planner', () => {
    const { modes, pause, load } = setup();
    modes.setMode('planner');
    load();
    pause.setSimulationPaused('user', false);
    expect(pause.isSimulationPaused).toBe(false);
    load();
    expect(pause.simulationPauseReasons).toEqual(['user']);
    expect(pause.isSimulationPaused).toBe(true);
  });

  it.each(['hmi', 'des', 'editor'])('document load in %s leaves simulation running', mode => {
    const { modes, pause, load } = setup();
    modes.setMode(mode);
    load();
    expect(pause.simulationPauseReasons).toEqual([]);
    expect(pause.isSimulationPaused).toBe(false);
  });

  it.each([true, false])('library drag adds and releases layout-edit preserving user pause %s', async paused => {
    const { plugin, modes, pause } = setup();
    modes.setMode('planner');
    pause.setSimulationPaused('user', paused);
    plugin.setDragEntry(VIRTUAL_ENTRY);
    await flush();
    expect(pause.simulationPauseReasons).toEqual(paused ? ['user', 'layout-edit'] : ['layout-edit']);
    expect(pause.isSimulationPaused).toBe(true);
    plugin.setDragEntry(null);
    expect(pause.simulationPauseReasons).toEqual(paused ? ['user'] : []);
    expect(pause.isSimulationPaused).toBe(paused);
  });
});
