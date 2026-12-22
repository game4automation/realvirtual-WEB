// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/core/hmi/App';
import GameHomeButton from '../src/core/hmi/GameHomeButton';
import { setGameView } from '../src/core/hmi/ui-context-store';
import { tooltipRegistry } from '../src/core/hmi/tooltip/tooltip-registry';
import { enterRecordingHmi, exitRecordingHmi } from '../src/core/engine/rv-recording-hmi';
import { getProjectStore } from '../src/core/project/project-store';
import { BUNDLED_REGISTRY_TIMEOUT_MS } from '../src/core/project/rv-bundled-registry';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { GameViewPlugin } from '../src/features/game-view.body';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';

// Keep App's shell selection and its real minimal shell, without a renderer or full toolbar.
vi.mock('../src/core/hmi/ViewportFrame', () => ({ ViewportFrame: () => null }));
vi.mock('../src/core/hmi/ConnectPanelHost', () => ({ ConnectPanelHost: () => null }));
vi.mock('../src/core/hmi/HMIShell', () => ({
  HMIShell: () => <div data-testid="full-hmi" />,
  SlotRenderer: () => null,
  getFloatingPanelRoot: () => null,
}));

const game = new GameViewPlugin();
const originalUrl = location.href;
const originalState = history.state;
const link = { name: 'Back to demos' };
const findHome = () => screen.findByRole('link', link, { timeout: 5000 });
const demo = { id: 'prj_sample', name: 'DemoRealvirtual', schemaVersion: 2, documents: [] };

function mount() {
  const viewer = {
    uiRegistry: new UIPluginRegistry(), modes: modeManagerDouble(),
    applyVisualSettings: vi.fn(), getPlugin: () => null, on: () => () => {},
  } as unknown as RVViewer;
  return render(<RVViewerProvider value={viewer}><App /></RVViewerProvider>);
}

function bundledDemo(ready = Promise.resolve()) {
  const registry = getProjectStore().getBundledRegistry();
  const getReady = vi.spyOn(registry, 'ready', 'get').mockReturnValue(ready);
  const read = vi.spyOn(registry.demo().backend, 'readManifest').mockResolvedValue(demo);
  return { getReady, read };
}

beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
  vi.spyOn(tooltipRegistry, 'getControllers').mockReturnValue([]);
  history.replaceState(null, '', '/viewer/?project=pinball&doc=game#view');
  setGameView(game, true);
});

afterEach(() => {
  cleanup();
  exitRecordingHmi();
  setGameView(game, false);
  history.replaceState(originalState, '', originalUrl);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Game View Home link', () => {
  it('waits for the registry and links to the clean start address with a 44 px target', async () => {
    let ready!: () => void;
    const { getReady, read } = bundledDemo(new Promise<void>(resolve => { ready = resolve; }));
    const { container } = mount();
    expect(container.querySelector('[data-rv-game-shell]')).toBeTruthy();
    await waitFor(() => expect(getReady).toHaveBeenCalled(), { timeout: 5000 });
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', link)).toBeNull();
    await act(async () => { ready(); });
    expect(read).toHaveBeenCalledOnce();
    const home = await findHome();
    expect(home.getAttribute('href')).toBe(location.origin + '/viewer/?welcome=open');
    expect(home.getAttribute('aria-label')).toBe('Back to demos');
    const { width, height } = home.getBoundingClientRect();
    expect([width, height]).toEqual([44, 44]);
  });

  it('hides the link when the synthetic demo entry has no manifest', async () => {
    const { read } = bundledDemo();
    read.mockResolvedValue(null);
    mount();
    await waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(screen.queryByRole('link', link)).toBeNull();
  });

  it('ignores a valid manifest that arrives after the deadline', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const { read } = bundledDemo();
    read.mockImplementation(async () => { await blocked; return demo; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { render(<GameHomeButton />); });
    expect(read).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(BUNDLED_REGISTRY_TIMEOUT_MS); release(); });
    expect(screen.queryByRole('link', link)).toBeNull();
  });

  it('removes Home in a recording and in the full HMI', async () => {
    const { read } = bundledDemo();
    const { container } = mount();
    await waitFor(() => expect(read).toHaveBeenCalledOnce(), { timeout: 5000 });
    await findHome();
    act(() => { enterRecordingHmi({}); });
    expect(container.querySelector('[data-rv-recording-shell]')).toBeTruthy();
    expect(screen.queryByRole('link', link)).toBeNull();
    act(() => exitRecordingHmi());
    await findHome();
    act(() => setGameView(game, false));
    expect(screen.getByTestId('full-hmi')).toBeTruthy();
    expect(screen.queryByRole('link', link)).toBeNull();
  });
});
