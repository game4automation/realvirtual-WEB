// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-370 §9.6 — the help button: click target, accessible name, kiosk,
 * mobile overflow menu and the configured base URL (F1, F6, F8, F9).
 *
 * Harness follows tests/ai-consent-gate.test.tsx — ActivityBar uses
 * `useViewer()`, so it needs the provider.
 */

import { type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar } from '../src/core/hmi/ActivityBar';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { activateContext, deactivateContext } from '../src/core/hmi/ui-context-store';
import { _resetHelpTopicRegistryForTests, registerHelpTopic } from '../src/core/hmi/help-topic-registry';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { requestWelcomeModal, setStartEntryEnabledForTests } from '../src/core/hmi/welcome-modal-store';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

vi.mock('../src/core/hmi/welcome-modal-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/welcome-modal-store')>();
  return { ...actual, requestWelcomeModal: vi.fn(actual.requestWelcomeModal) };
});

const layout = vi.hoisted(() => ({ mobile: false }));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({}),
}));

vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
vi.mock('../src/core/hmi/WelcomeModal', () => ({ WelcomeModalHost: ({ open }: { open: boolean }) => open ? <div>Chooser</div> : null }));

function createViewer(setup?: (lpm: LeftPanelManager) => void) {
  const leftPanelManager = new LeftPanelManager();
  setup?.(leftPanelManager);
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined,
    getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
  };
  return {
    whenDocumentOpened: () => Promise.resolve({ openId: 1 }),
    whenSceneReady: () => Promise.resolve(),
    leftPanelManager,
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    applyVisualSettings: vi.fn(),
    clearModel: vi.fn(),
    renderBackend: 'three',
    hasRenderBackend: () => false,
    onRenderBackendChange: () => () => undefined,
    setRenderBackend: vi.fn(),
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? editorPlugin : null),
    on: () => () => undefined,
  };
}

// Start is the Welcome window's toggle: `ui.panel.toggle {panelId:'welcome'}` (plan-2578 P4). The real
// core openers are registered on the stand-in viewer, as the editor plugin does.
const releaseWindows: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });
function renderWithViewer(node: ReactNode, viewer: ReturnType<typeof createViewer>) {
  releaseWindows.push(registerCoreWindows(viewer as never, viewer.getPlugin('rv-extras-editor') as never));
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

const helpButton = () => screen.getByRole('button', { name: /help/i });

beforeEach(() => {
  vi.mocked(requestWelcomeModal).mockClear();
  layout.mobile = false;
  _resetHelpTopicRegistryForTests();
  setAppConfig({});
  localStorage.removeItem('rv-left-panel-active');
  localStorage.setItem('rv-welcome-dismissed', '1');
});

afterEach(() => {
  cleanup();
  for (const release of releaseWindows.splice(0)) release();
  localStorage.removeItem('rv-welcome-dismissed');
  deactivateContext('kiosk');
  _resetHelpTopicRegistryForTests();
  setAppConfig({});
  setStartEntryEnabledForTests(false);
  vi.restoreAllMocks();
});

describe('help entry in the activity bar', () => {
  it('has no Start entry outside the public demo build', () => {
    renderWithViewer(<ActivityBar />, createViewer());
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });
  it('offers Start in the desktop top group and opens the chooser on demand', async () => {
    setStartEntryEnabledForTests(true);
    localStorage.setItem('rv-welcome-dismissed', '1');
    renderWithViewer(<ActivityBar />, createViewer());
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    // The toggle dispatches through the registry; the welcome opener requests the chooser once.
    expect(await screen.findByText('Chooser')).toBeTruthy();
    expect(requestWelcomeModal).toHaveBeenCalledTimes(1);
  });
  it('offers Start in the compact menu', async () => {
    setStartEntryEnabledForTests(true);
    localStorage.setItem('rv-welcome-dismissed', '1');
    layout.mobile = true;
    renderWithViewer(<ActivityBar />, createViewer());
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start' }));
    expect(await screen.findByText('Chooser')).toBeTruthy();
    expect(requestWelcomeModal).toHaveBeenCalledTimes(1);
  });
  it('opens the derived topic in a new tab', () => {
    const spy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderWithViewer(<ActivityBar />, createViewer((lpm) => lpm.open('layout-planner', 300, 'left')));
    fireEvent.click(helpButton());
    expect(spy).toHaveBeenCalledWith(
      'https://realvirtual.io/doc/web/planner/overview/', '_blank', 'noopener,noreferrer',
    );
  });

  it('opens the documentation root when nothing is open', () => {
    const spy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderWithViewer(<ActivityBar />, createViewer());
    fireEvent.click(helpButton());
    expect(spy).toHaveBeenCalledWith(
      'https://realvirtual.io/doc/web/', '_blank', 'noopener,noreferrer',
    );
  });

  it('announces target and new tab in the accessible name', () => {
    renderWithViewer(<ActivityBar />, createViewer((lpm) => lpm.open('connect', 280, 'right')));
    expect(screen.getByRole('button', { name: /help for CONNECT \(new tab\)/i })).toBeTruthy();
  });

  it('updates the accessible name when a plugin contributes a topic', () => {
    const viewer = createViewer();
    renderWithViewer(<ActivityBar />, viewer);
    expect(screen.getByRole('button', { name: /help for realvirtual/i })).toBeTruthy();
    act(() => { registerHelpTopic('plugin:test', { slug: 'des/overview' }); });
    expect(screen.getByRole('button', { name: /help for DES/i })).toBeTruthy();
  });

  it('hides the button in kiosk context', () => {
    activateContext('kiosk');
    renderWithViewer(<ActivityBar />, createViewer());
    expect(screen.queryByRole('button', { name: /help/i })).toBeNull();
  });

  it('offers help in the mobile overflow menu', () => {
    layout.mobile = true;
    const spy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderWithViewer(<ActivityBar />, createViewer());
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const item = screen.getByRole('menuitem', { name: 'Help' });
    fireEvent.click(item);
    expect(spy).toHaveBeenCalledWith(
      'https://realvirtual.io/doc/web/', '_blank', 'noopener,noreferrer',
    );
  });

  it('drops the mobile entry in kiosk context too', () => {
    layout.mobile = true;
    activateContext('kiosk');
    renderWithViewer(<ActivityBar />, createViewer());
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.queryByRole('menuitem', { name: 'Help' })).toBeNull();
  });

  // F6 on the click path — the shared helper alone is not proof.
  it('honours a configured base URL', () => {
    setAppConfig({ docs: { baseUrl: 'https://kunde.example/hilfe/' } });
    const spy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderWithViewer(<ActivityBar />, createViewer((lpm) => lpm.open('connect', 280, 'right')));
    fireEvent.click(helpButton());
    expect(spy).toHaveBeenCalledWith(
      'https://kunde.example/hilfe/connect/overview/', '_blank', 'noopener,noreferrer',
    );
  });

  it('stays out of the way of a shell whose allowlist omits it', () => {
    renderWithViewer(<ActivityBar entryAllowlist={['about']} />, createViewer());
    expect(screen.queryByRole('button', { name: /help/i })).toBeNull();
  });
});
