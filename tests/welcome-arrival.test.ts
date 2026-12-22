// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineWelcomeArrivalFeature } from '../src/features/welcome-arrival.register';
import { activate } from '../src/features/welcome-arrival.body';
import { preloadWindowCommandsForTests, registerStandInWindow } from './helpers/window-commands';

const originalUrl = location.href;
const originalState = history.state;
const clearListeners = new Set<() => void>();
const viewer = {
  on(event: string, listener: () => void) {
    if (event === 'model-cleared') clearListeners.add(listener);
    return () => clearListeners.delete(listener);
  },
} as unknown as RVViewer;

let unregister: (() => void) | undefined;
function registerWelcome() {
  const open = vi.fn();
  unregister = registerStandInWindow('welcome', { kind: 'overlay', open, close: vi.fn(), isOpen: () => false });
  return open;
}

beforeAll(preloadWindowCommandsForTests);
beforeEach(() => {
  history.replaceState({ page: 1 }, '', '?welcome=open&lang=en#details');
});
afterEach(() => {
  for (const clear of clearListeners) clear();
  clearListeners.clear();
  unregister?.();
  unregister = undefined;
  history.replaceState(originalState, '', originalUrl);
  vi.restoreAllMocks();
});

describe('Welcome arrival', () => {
  it('opens the registered overlay through the UI command once and consumes only welcome', async () => {
    const open = registerWelcome();
    const execute = vi.spyOn(commandRegistry, 'execute');
    await Promise.all([activate(viewer), activate(viewer)]);
    await activate(viewer);
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.open', { panelId: 'welcome' }, { origin: 'ui', viewer });
    expect(open).toHaveBeenCalledOnce();
    expect(location.search + location.hash).toBe('?lang=en#details');
    expect(history.state).toEqual({ page: 1 });
  });

  it('waits for a late window registration after scene:ready', async () => {
    const features = new FeatureLoader(viewer);
    defineWelcomeArrivalFeature(features);
    const execute = vi.spyOn(commandRegistry, 'execute');
    await features.ensureForTrigger('scene:ready');
    expect(execute).not.toHaveBeenCalled();
    expect(location.search).toContain('welcome=open');
    const open = registerWelcome();
    await vi.waitFor(() => expect(location.search).toBe('?lang=en'));
    expect(open).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('leaves the URL alone without a window and stops waiting at model clear', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute');
    await activate(viewer);
    for (const clear of clearListeners) clear();
    expect(clearListeners.size).toBe(0);
    registerWelcome();
    expect(execute).not.toHaveBeenCalled();
    expect(location.search).toBe('?welcome=open&lang=en');
  });

  it.each(['doc', 'project', 'projectUrl', 'scene', 'model'])('respects an explicit %s deep link', async key => {
    history.replaceState(null, '', '?welcome=open&' + key + '=pinball');
    registerWelcome();
    const execute = vi.spyOn(commandRegistry, 'execute');
    await activate(viewer);
    expect(execute).not.toHaveBeenCalled();
    expect(location.search).toContain('welcome=open');
  });

  it('still opens when boot writes the default document into history', async () => {
    const entry = new PerformanceMark(location.href);
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([entry]);
    history.replaceState(null, '', '?welcome=open&doc=start');
    const open = registerWelcome();
    await activate(viewer);
    expect(open).toHaveBeenCalledOnce();
    expect(location.search).toBe('?doc=start');
  });

  it.each(['?lang=en', '?welcome=0'])('ignores a page without an open request (%s)', async search => {
    history.replaceState(null, '', search);
    registerWelcome();
    const execute = vi.spyOn(commandRegistry, 'execute');
    await activate(viewer);
    expect(execute).not.toHaveBeenCalled();
    expect(location.search).toBe(search);
  });
});
