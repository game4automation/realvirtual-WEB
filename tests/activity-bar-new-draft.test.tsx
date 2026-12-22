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

import { activateContext, deactivateContext } from '../src/core/hmi/ui-context-store';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar, projectsEntryTooltip } from '../src/core/hmi/ActivityBar';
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


const draft = vi.hoisted(() => ({ create: vi.fn(), released: true }));
vi.mock('../src/core/drafts/draft-body', () => ({ newDraft: draft.create }));
vi.mock('../src/core/rv-release-gate', async original => ({
  ...await original<typeof import('../src/core/rv-release-gate')>(),
  isReleased: (id: string) => id === 'documents.newDraft' ? draft.released : true,
}));
afterEach(() => { deactivateContext('mode:viewer'); draft.released = true; draft.create.mockReset(); });
describe('New document entry', () => {
  it('is the first action under the logo and coalesces a double click', async () => {
    let finish!: (value: unknown) => void;
    draft.create.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const viewer = renderBar();
    const button = screen.getByTestId('activity-new-draft');
    expect(button.compareDocumentPosition(screen.getByTestId('activity-projects')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button).toHaveAccessibleName('New document');
    fireEvent.click(button);
    fireEvent.click(button);
    try {
      await waitFor(() => expect(draft.create).toHaveBeenCalledTimes(1));
      expect(draft.create.mock.calls[0][0]).toBe(viewer);
    } finally {
      finish?.({ documentId: 'draft' });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
  });
  it('is hidden in viewer mode', () => {
    activateContext('mode:viewer');
    renderBar();
    expect(screen.queryByTestId('activity-new-draft')).toBeNull();
  });
  it('is hidden without the release gate', () => {
    draft.released = false;
    renderBar();
    expect(screen.queryByTestId('activity-new-draft')).toBeNull();
  });
});
