// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.3 — the activity bar as a row of window toggles
 * (ui-surfaces W2 "toggle + X", W6 "nothing opens on hover", W7 "a toggle shows
 * its state"; Thomas 01.12.2026).
 *
 *  - `aria-pressed` follows the open state of the window a button toggles.
 *  - Start toggles the Welcome window.
 *  - Projects: hover opens nothing; a left click toggles the dashboard (resuming
 *    where it was) and closes an open Recent flyout, never opens Recent; a
 *    right-click toggles Recent; a touch long-press (fake timers) toggles Recent
 *    exactly once even with the browser's own `contextmenu` and the synthetic
 *    `click` that follow it, and the dashboard stays shut; after a right-click
 *    the flyout's search field has the focus.
 *
 * Harness follows tests/help-activity-bar.test.tsx.
 */

import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar, projectsEntryTooltip } from '../src/core/hmi/ActivityBar';
import { activateContext, deactivateContext, RECEIVER_CONTEXT } from '../src/core/hmi/ui-context-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import {
  _resetWelcomeModalForTests, setStartEntryEnabledForTests, setWelcomeModalOpen,
  subscribeWelcomeModalCloseRequests, subscribeWelcomeModalRequests,
} from '../src/core/hmi/welcome-modal-store';
import {
  closeProjectsDashboard, getProjectsDashboardSnapshot, getRecentDocumentsOpen,
  resetProjectsDashboardForTests, setProjectsView, setRecentDocumentsOpen, subscribeRecentDocumentsOpen,
} from '../src/core/hmi/projects/projects-dashboard-store';
import { RecentDocumentsPopover } from '../src/core/hmi/projects/RecentDocumentsPopover';
import { setAiEntryHandler, setAiEntryOpen } from '../src/core/hmi/ai-entry-store';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const layout = vi.hoisted(() => ({ mobile: false }));
const bridge = vi.hoisted(() => ({
  snapshot: { connected: false, enabled: false, aiEnabled: false, toolCount: 0, toolNames: [] as string[] },
}));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));
vi.mock('../src/hooks/use-mcp-bridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mcp-bridge')>(),
  useMcpBridge: () => bridge.snapshot,
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
vi.mock('../src/core/hmi/WelcomeModal', () => ({ WelcomeModalHost: () => null }));

function createViewer() {
  const leftPanelManager = new LeftPanelManager();
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    panelOpen: false,
    subscribe: () => () => undefined,
    getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
    clearSelection: vi.fn(),
    getSelectedNode: () => null,
  };
  return {
    whenDocumentOpened: () => new Promise(() => {}),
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
    // The annotations plugin backs the Annotations window (its opener refuses without it).
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? editorPlugin : id === 'annotations' ? {} : null),
    on: () => () => undefined,
  };
}

// The bar's toggles are views of `ui.panel.toggle` with no direct path (plan-2578
// P4): the windows' real openers are registered as the editor plugin does.
const windowReleases: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });

function renderBar(extra?: ReactNode) {
  const viewer = createViewer();
  windowReleases.push(registerCoreWindows(viewer as never, viewer.getPlugin('rv-extras-editor') as never));
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>
        <ActivityBar />
        {extra}
      </RVViewerProvider>
    </ThemeProvider>,
  );
  return viewer;
}

it.each([false, true])('uses one menu for receiver windows (mobile=%s)', mobile => {
  layout.mobile = mobile;
  activateContext(RECEIVER_CONTEXT);
  renderBar();
  expect(screen.queryByTestId('activity-bar')).toBeNull();
  const menu = screen.getByRole('button', { name: 'Menu' });
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(menu);
  expect(menu.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
  expect(!!screen.queryByRole('button', { name: 'Hierarchy' })).toBe(!mobile);
  fireEvent.click(screen.getByTestId('activity-projects-menu-item'));
  expect(dashboardOpen()).toBe(true);
  expect(menu.getAttribute('aria-expanded')).toBe('false');
  act(() => deactivateContext(RECEIVER_CONTEXT));
  expect(!!screen.queryByTestId('activity-bar')).toBe(!mobile);
});

/** The recents flyout bound to the store, the way the dashboard host binds it. */
function BoundRecents() {
  const open = useSyncExternalStore(subscribeRecentDocumentsOpen, getRecentDocumentsOpen);
  return (
    <RecentDocumentsPopover open={open} entries={[]} rowStates={new Map()} modeLabel={() => undefined}
      busy={false} onOpen={() => {}} onClose={() => setRecentDocumentsOpen(false)} />
  );
}

const projects = () => screen.getByTestId('activity-projects');
const dashboardOpen = () => getProjectsDashboardSnapshot().open;

beforeEach(() => {
  resetProjectsDashboardForTests();
  setRecentDocumentsOpen(false);
  setAppConfig({});
  localStorage.removeItem('rv-left-panel-active');
  localStorage.setItem('rv-welcome-dismissed', '1');
});

afterEach(() => {
  cleanup();
  deactivateContext(RECEIVER_CONTEXT);
  for (const release of windowReleases.splice(0)) release();
  vi.useRealTimers();
  layout.mobile = false;
  bridge.snapshot = { connected: false, enabled: false, aiEnabled: false, toolCount: 0, toolNames: [] };
  setAiEntryHandler(null);
  setAiEntryOpen(false);
  setRecentDocumentsOpen(false);
  closeProjectsDashboard();
  setStartEntryEnabledForTests(false);
  _resetWelcomeModalForTests();
  localStorage.removeItem('rv-welcome-dismissed');
  setAppConfig({});
});

describe('aria-pressed follows the open window (W7)', () => {
  it('adds no legal button to the desktop bar (desktop terms stay in the demo link)', () => {
    renderBar();
    expect(screen.queryByRole('button', { name: 'Terms of use / Legal' })).toBeNull();
  });

  it('keeps the legal terms reachable in the mobile menu after notices are closed', () => {
    layout.mobile = true;
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const legal = screen.getByRole('menuitem', { name: 'Terms of use / Legal' });
    expect(legal).toHaveAttribute('href', 'https://realvirtual.io/en/terms/#part-b');
    expect(legal).toHaveAttribute('target', '_blank');
    // Grow starts at scaleY(0.5625), shrinking 44px to 24.75px. The mobile
    // transition must preserve the layout hit target from the first frame.
    expect(legal.offsetHeight).toBeGreaterThanOrEqual(44);
    expect(legal.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  });

  it('Annotations: pressed while its docked window is open, released after the second click', () => {
    const viewer = renderBar();
    const button = screen.getByRole('button', { name: 'Annotations' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(button);
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBe('annotations');
    expect(button).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'false');
  });

  it('Projects: pressed while the dashboard is open', () => {
    renderBar();
    expect(projects()).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(projects());
    expect(projects()).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Start toggles the Welcome window (W2)', () => {
  it('opens when closed, asks the open window to close on the second press', () => {
    setStartEntryEnabledForTests(true);
    const opens = vi.fn();
    const closes = vi.fn();
    const offOpen = subscribeWelcomeModalRequests(opens);
    const offClose = subscribeWelcomeModalCloseRequests(closes);
    try {
      renderBar();
      const start = screen.getByRole('button', { name: 'Start' });
      expect(start).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(start);
      expect(opens).toHaveBeenCalledTimes(1);
      expect(closes).not.toHaveBeenCalled();
      // The modal reports itself open through the store.
      act(() => { setWelcomeModalOpen(true); });
      expect(start).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(start);
      expect(closes).toHaveBeenCalledTimes(1);
      expect(opens).toHaveBeenCalledTimes(1);
    } finally {
      offOpen();
      offClose();
    }
  });
});

describe('Projects button (W6, Thomas 01.12.2026)', () => {
  it('hovering opens nothing', () => {
    vi.useFakeTimers();
    renderBar();
    fireEvent.pointerOver(projects(), { pointerType: 'mouse' });
    fireEvent.mouseOver(projects());
    fireEvent.mouseEnter(projects());
    act(() => { vi.advanceTimersByTime(5000); });
    expect(getRecentDocumentsOpen()).toBe(false);
    expect(dashboardOpen()).toBe(false);
  });

  it('left click toggles the dashboard and never opens Recent', () => {
    renderBar();
    fireEvent.click(projects());
    expect(dashboardOpen()).toBe(true);
    expect(getRecentDocumentsOpen()).toBe(false);
    fireEvent.click(projects());
    expect(dashboardOpen()).toBe(false);
    expect(getRecentDocumentsOpen()).toBe(false);
  });

  it('left click resumes the dashboard where it was left', () => {
    renderBar();
    fireEvent.click(projects());
    act(() => { setProjectsView('projects'); });
    fireEvent.click(projects());
    expect(dashboardOpen()).toBe(false);
    fireEvent.click(projects());
    expect(dashboardOpen()).toBe(true);
    expect(getProjectsDashboardSnapshot().view).toBe('projects');
  });

  it('left click with Recent open: Recent closes, the dashboard opens', () => {
    renderBar();
    fireEvent.contextMenu(projects());
    expect(getRecentDocumentsOpen()).toBe(true);
    fireEvent.pointerDown(projects(), { pointerType: 'mouse', button: 0 });
    fireEvent.click(projects(), { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(false);
    expect(dashboardOpen()).toBe(true);
  });

  it('left click with dashboard AND Recent open: both close', () => {
    renderBar();
    fireEvent.click(projects());
    fireEvent.contextMenu(projects());
    expect(getRecentDocumentsOpen()).toBe(true);
    fireEvent.pointerDown(projects(), { pointerType: 'mouse', button: 0 });
    fireEvent.click(projects(), { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(false);
    expect(dashboardOpen()).toBe(false);
  });

  it('right-click toggles Recent (twice = closed) and suppresses the browser menu', () => {
    renderBar();
    const notPrevented = fireEvent.contextMenu(projects());
    expect(notPrevented).toBe(false);
    expect(getRecentDocumentsOpen()).toBe(true);
    expect(dashboardOpen()).toBe(false);
    fireEvent.pointerDown(projects(), { pointerType: 'mouse', button: 2 });
    fireEvent.contextMenu(projects());
    expect(getRecentDocumentsOpen()).toBe(false);
    expect(dashboardOpen()).toBe(false);
  });

  it('long-press: toggles Recent exactly once; the native contextmenu and the synthetic click change nothing', () => {
    vi.useFakeTimers();
    renderBar();
    fireEvent.pointerDown(projects(), { pointerType: 'touch', clientX: 20, clientY: 80 });
    act(() => { vi.advanceTimersByTime(499); });
    expect(getRecentDocumentsOpen()).toBe(false);
    act(() => { vi.advanceTimersByTime(10); });
    expect(getRecentDocumentsOpen()).toBe(true);
    // What the browser sends after a touch long-press.
    fireEvent.contextMenu(projects());
    fireEvent.pointerUp(projects(), { pointerType: 'touch' });
    fireEvent.click(projects(), { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(true);
    expect(dashboardOpen()).toBe(false);
    // The next plain tap is a plain click again: the dashboard opens, Recent closes.
    fireEvent.pointerDown(projects(), { pointerType: 'touch', clientX: 20, clientY: 80 });
    fireEvent.pointerUp(projects(), { pointerType: 'touch' });
    fireEvent.click(projects(), { detail: 1 });
    expect(dashboardOpen()).toBe(true);
    expect(getRecentDocumentsOpen()).toBe(false);
  });

  it('long-press where the browser sends contextmenu BEFORE the timer: still exactly once', () => {
    vi.useFakeTimers();
    renderBar();
    fireEvent.pointerDown(projects(), { pointerType: 'touch', clientX: 20, clientY: 80 });
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.contextMenu(projects());
    expect(getRecentDocumentsOpen()).toBe(true);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(getRecentDocumentsOpen()).toBe(true);
    fireEvent.pointerUp(projects(), { pointerType: 'touch' });
    fireEvent.click(projects(), { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(true);
    expect(dashboardOpen()).toBe(false);
  });

  it('a keyboard activation after a right-click still toggles the dashboard', () => {
    renderBar();
    fireEvent.contextMenu(projects());
    expect(getRecentDocumentsOpen()).toBe(true);
    // Enter / Space on a button dispatch a click with detail 0.
    fireEvent.click(projects(), { detail: 0 });
    expect(dashboardOpen()).toBe(true);
  });

  it('after a right-click the flyout search field has the focus', async () => {
    renderBar(<BoundRecents />);
    fireEvent.contextMenu(projects());
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
  });

  it('the tooltip names right-click and the shortcut; the accessible name stays the entry title', () => {
    expect(projectsEntryTooltip('Projects', false)).toBe('Projects · Right-click for recent projects (Ctrl+Shift+F)');
    // Under a kiosk lock the flyout is unreachable and not advertised.
    expect(projectsEntryTooltip('Projects', true)).toBe('Projects');
    renderBar();
    expect(projects()).toHaveAttribute('aria-label', 'Projects');
  });
});

describe('AI entry: aria-pressed is the AI window, not the connection (W7)', () => {
  const ai = () => screen.getByRole('button', { name: /^AI control/ });

  it('connected, window closed: accented but not pressed', () => {
    setAiEntryHandler(async () => true);
    bridge.snapshot = { connected: true, enabled: true, aiEnabled: true, toolCount: 3, toolNames: [] };
    renderBar();
    expect(ai()).toHaveClass('MuiIconButton-colorPrimary');
    expect(ai()).toHaveAttribute('aria-pressed', 'false');
  });

  it('window open: pressed, connected or not', () => {
    setAiEntryHandler(async () => true);
    renderBar();
    expect(ai()).toHaveAttribute('aria-pressed', 'false');
    act(() => { setAiEntryOpen(true); });
    expect(ai()).toHaveAttribute('aria-pressed', 'true');
    act(() => { setAiEntryOpen(false); });
    expect(ai()).toHaveAttribute('aria-pressed', 'false');
  });

  it('connected and open: pressed; closing the window releases it while the accent stays', () => {
    setAiEntryHandler(async () => true);
    bridge.snapshot = { connected: true, enabled: true, aiEnabled: true, toolCount: 3, toolNames: [] };
    renderBar();
    act(() => { setAiEntryOpen(true); });
    expect(ai()).toHaveAttribute('aria-pressed', 'true');
    act(() => { setAiEntryOpen(false); });
    expect(ai()).toHaveAttribute('aria-pressed', 'false');
    expect(ai()).toHaveClass('MuiIconButton-colorPrimary');
  });

  it('without the AI window (Community: opens Settings ▸ AI) the entry is no toggle', () => {
    bridge.snapshot = { connected: true, enabled: true, aiEnabled: true, toolCount: 3, toolNames: [] };
    renderBar();
    expect(ai()).not.toHaveAttribute('aria-pressed');
    // The handler arriving later (plugin activation) turns it into a toggle.
    act(() => { setAiEntryHandler(async () => true); });
    expect(ai()).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('mobile "⋮" menu: the Projects row has the same gestures (W6)', () => {
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  const row = () => screen.getByTestId('activity-projects-menu-item');
  const menuOpen = () => screen.queryByRole('menu') !== null;

  beforeEach(() => { layout.mobile = true; });

  it('tap toggles the dashboard and never opens Recent', () => {
    renderBar();
    openMenu();
    fireEvent.click(row(), { detail: 1 });
    expect(dashboardOpen()).toBe(true);
    expect(getRecentDocumentsOpen()).toBe(false);
    openMenu();
    fireEvent.click(row(), { detail: 1 });
    expect(dashboardOpen()).toBe(false);
    expect(getRecentDocumentsOpen()).toBe(false);
  });

  it('tap with Recent open: Recent closes, the dashboard opens', () => {
    renderBar();
    act(() => { setRecentDocumentsOpen(true); });
    openMenu();
    fireEvent.pointerDown(row(), { pointerType: 'touch', clientX: 200, clientY: 80 });
    fireEvent.pointerUp(row(), { pointerType: 'touch' });
    fireEvent.click(row(), { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(false);
    expect(dashboardOpen()).toBe(true);
  });

  it('right-click toggles Recent, closes the menu, suppresses the browser menu', () => {
    renderBar();
    openMenu();
    const notPrevented = fireEvent.contextMenu(row());
    expect(notPrevented).toBe(false);
    expect(getRecentDocumentsOpen()).toBe(true);
    expect(dashboardOpen()).toBe(false);
  });

  it('long-press toggles Recent exactly once and closes the menu; the synthetic click opens nothing', () => {
    vi.useFakeTimers();
    renderBar();
    openMenu();
    expect(menuOpen()).toBe(true);
    const item = row();
    fireEvent.pointerDown(item, { pointerType: 'touch', clientX: 200, clientY: 80 });
    act(() => { vi.advanceTimersByTime(499); });
    expect(getRecentDocumentsOpen()).toBe(false);
    act(() => { vi.advanceTimersByTime(10); });
    expect(getRecentDocumentsOpen()).toBe(true);
    // What the browser sends after a touch long-press, on the (closing) row.
    fireEvent.contextMenu(item);
    fireEvent.pointerUp(item, { pointerType: 'touch' });
    fireEvent.click(item, { detail: 1 });
    expect(getRecentDocumentsOpen()).toBe(true);
    expect(dashboardOpen()).toBe(false);
    // The menu was asked to close (it fades out; its open state is gone).
    act(() => { vi.advanceTimersByTime(1000); });
    expect(menuOpen()).toBe(false);
  });

  it('the flyout anchors at the "⋮" button on mobile', () => {
    renderBar();
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveAttribute('data-recent-documents-trigger');
  });
});
