// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 5, A — Thomas: "the X of the Projects window does
 * nothing". In real Chromium, with the real dashboard and the real core opener:
 * the toggle opens it, its X closes it and the toggle's `aria-pressed` returns
 * to false; Escape the same. And COLD: right after mount, before the
 * `ui.panel.*` implementation was ever loaded, with a document change while it
 * loads (Codex N5) — the click must still close the window, never vanish.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../../src/core/rv-viewer';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../../src/core/hmi/ui-panel-commands';
import { HMIShell } from '../../src/core/hmi/HMIShell';
import { ProjectsDashboard } from '../../src/core/hmi/projects/ProjectsDashboard';
import { getProjectsDashboardSnapshot, resetProjectsDashboardForTests } from '../../src/core/hmi/projects/projects-dashboard-store';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../../src/core/hmi/core-window-openers';
import { useWindowToggle } from '../../src/core/hmi/register-window';
import type { RvExtrasEditorPlugin } from '../../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { activateContext, deactivateContext } from '../../src/core/hmi/ui-context-store';
import { _resetWindowStack } from '../../src/core/hmi/window-stack';

const pluginStub = {
  getSnapshot: () => ({ showInspector: false, selectedNodePath: null, selectedNode: null, settingsOpen: false }),
  getSelectedNode: () => null, clearSelection: () => {}, subscribe: () => () => {}, panelOpen: false,
} as unknown as RvExtrasEditorPlugin;

let release: (() => void) | null = null;
function makeViewer(): RVViewer & { documentOpenId: number } {
  const viewer = {
    leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined, registry: null,
    documentOpenId: 1, currentModelRoot: null, on: () => () => {},
  } as unknown as RVViewer & { documentOpenId: number };
  release = registerCoreWindows(viewer, pluginStub);
  return viewer;
}

/** The Projects toggle: the view of `ui.panel.toggle {panelId:'projects'}`, as the activity bar's. */
function ProjectsToggle() {
  const { buttonProps } = useWindowToggle('projects');
  return <button type="button" data-testid="projects-toggle" {...buttonProps}>Projects</button>;
}

function mount(viewer: RVViewer) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <HMIShell>
          <ProjectsToggle />
          <ProjectsDashboard title="Projects"><div>cards</div></ProjectsDashboard>
        </HMIShell>
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

const toggle = () => screen.getByTestId('projects-toggle');
const dashboardShown = () => {
  const region = document.querySelector('[role=region][aria-label=Projects]') as HTMLElement | null;
  return !!region && getComputedStyle(region).display !== 'none';
};
const closeButton = () => {
  const region = document.querySelector('[role=region][aria-label=Projects]') as HTMLElement;
  return [...region.querySelectorAll('button')].find(b => /^close/i.test(b.getAttribute('aria-label') ?? ''))!;
};

describe('Projects window X (plan-2578 fix 5, A)', () => {
  beforeEach(() => {
    // The shell's own dashboard host boots a project store; the dashboard is mounted directly.
    activateContext('mode:viewer');
    resetProjectsDashboardForTests();
    ensureUiPanelCommandsRegistered(commandRegistry);
  });
  afterEach(() => {
    cleanup(); release?.(); release = null;
    _resetWindowStack(); resetProjectsDashboardForTests(); deactivateContext('mode:viewer');
  });

  it('the toggle opens it, the X closes it and the toggle is unpressed again; Escape the same', async () => {
    mount(makeViewer());
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle());
    await waitFor(() => expect(dashboardShown()).toBe(true));
    expect(toggle().getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(closeButton());
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(false));
    expect(toggle().getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle());
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(false));
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
  });

  it('cold, right after mount, with a document change while the command loads: the X still closes', async () => {
    const viewer = makeViewer();
    mount(viewer);
    fireEvent.click(toggle());
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
    // Back to cold: the next close loads its implementation again.
    commandRegistry.invalidateImpl('ui.panel.close');
    fireEvent.click(closeButton());
    viewer.documentOpenId = 2; // a project opens while the command loads
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(false));
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
  });
});
