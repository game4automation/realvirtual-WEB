// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { SimulationRuntime } from '../src/core/engine/rv-simulation-runtime';
import { DESWorkspacePlugin } from '../src/plugins/des/des-workspace-plugin';
import { SimModeToggle } from '../src/plugins/sim-controller/SimModeToggle';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('DES workspace preparation loading', () => {
  it.each(['mode', 'model', 'activate'] as const)('%s waits only for unready preparations', async path => {
    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const loading = new Promise<void>(resolve => { finish = resolve; });
    const features = new FeatureLoader(null);
    const kernel = { hasDesRunner: () => true, setMode: vi.fn(), mode: 'continuous' };
    const runtime = new SimulationRuntime({
      getKernel: () => kernel as never, getLoop: () => { throw new Error('unused'); }, emit() {},
      runCodeReady: () => features.runCodeReady, ensureDiscrete: () => features.preloadAll(),
    });
    const viewer = { simulationKernel: kernel, features, runtime, modes: { activeMode: 'des' } };
    const plugin = new DESWorkspacePlugin();
    const activate = () => path === 'mode' ? plugin.onModeActivate('des', viewer as never)
      : path === 'model' ? plugin.onModelLoaded(null as never, viewer as never) : plugin.onActivate(viewer as never);
    const asyncMode = vi.spyOn(runtime, 'setModeAsync');
    expect(activate()).toBeUndefined(); expect(kernel.setMode).toHaveBeenCalledWith('des');
    expect(asyncMode).not.toHaveBeenCalled(); kernel.setMode.mockClear();
    features.addRunHook('cold', { preload: () => { entered(); return loading; }, prepare() {} });
    expect(activate()).toBeUndefined(); await started;
    expect(kernel.setMode).not.toHaveBeenCalled(); expect(asyncMode).toHaveBeenCalledOnce();
    finish(); await asyncMode.mock.results[0].value;
    expect(kernel.setMode).toHaveBeenCalledWith('des');
  });

  it.each(['workspace', 'toggle'] as const)('%s synchronously supersedes a cold DES request after its owner unregisters', async path => {
    let finish!: () => void, enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const loading = new Promise<void>(resolve => { finish = resolve; });
    const features = new FeatureLoader(null);
    const kernel = {
      mode: path === 'toggle' ? 'des' : 'continuous', isSwitching: false,
      hasDesRunner: () => true, desControl: () => null,
      setMode: vi.fn((mode: string) => { kernel.mode = mode; }),
    };
    const runtime = new SimulationRuntime({
      getKernel: () => kernel as never, getLoop: () => { throw new Error('unused'); }, emit() {},
      runCodeReady: () => features.runCodeReady, ensureDiscrete: () => features.preloadAll(),
    });
    const viewer = { simulationKernel: kernel, features, runtime, modes: { activeMode: 'des' }, on: () => () => {} };
    const unregister = features.addRunHook('cold', { preload: () => { enter(); return loading; }, prepare() {} });
    const asyncMode = vi.spyOn(runtime, 'setModeAsync');
    const plugin = new DESWorkspacePlugin();
    plugin.onModeActivate('des', viewer as never);
    await entered;
    unregister();
    expect(features.runCodeReady).toBe(true);
    if (path === 'workspace') plugin.onModeDeactivate('des', viewer as never);
    else {
      const ui = render(createElement(SimModeToggle, { viewer: viewer as never }));
      fireEvent.click(ui.getByTestId('sim-mode-realtime'));
    }
    // The newer warm request reaches the kernel in the same call stack.
    expect(kernel.setMode.mock.calls).toEqual([['continuous']]);
    expect(kernel.mode).toBe('continuous'); expect(asyncMode).toHaveBeenCalledOnce();
    finish(); await asyncMode.mock.results[0].value;
    expect(kernel.mode).toBe('continuous');
    expect(kernel.setMode.mock.calls).toEqual([['continuous']]);
  });
});
