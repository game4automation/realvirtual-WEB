// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ProjectsDashboard shell — the accessibility and dismissal contracts
 * (plan-372 §3.1/§3.4, Phase 7).
 *
 * Two of these are explicit plan requirements that are easy to "fix" wrongly
 * later: the overlay is announced as a region and NOT a dialog, and it does
 * NOT trap focus. Both exist so the mobile ActivityBar pill above it stays
 * reachable — a focus trap would leave a phone user with no way out.
 */

import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

// The shell reads viewport insets, which needs a live viewer context. The
// insets are layout, not behaviour, so a fixed stub keeps these tests about
// the accessibility and dismissal contracts.
vi.mock('../src/hooks/use-viewport-insets', () => ({
  useViewportInsets: () => ({ left: 0, right: 0, top: 0 }),
}));
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ProjectsDashboard } from '../src/core/hmi/projects/ProjectsDashboard';
import {
  getProjectsDashboardSnapshot,
  openProjectsDashboard,
  resetProjectsDashboardForTests,
} from '../src/core/hmi/projects/projects-dashboard-store';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import type { RVViewer } from '../src/core/rv-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

// The X and Escape are views of `ui.panel.close {panelId:'projects'}` with no
// direct path (plan-2578 P4): the real `projects` opener is registered here.
const viewer = { leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined } as unknown as RVViewer;
let releaseWindows = () => {};
beforeAll(async () => {
  await preloadWindowCommandsForTests();
  releaseWindows = registerCoreWindows(viewer, { subscribe: () => () => {} } as never);
});
afterAll(() => releaseWindows());
beforeEach(() => resetProjectsDashboardForTests());
afterEach(() => cleanup());

function renderShell(props: { onBack?: () => void } = {}) {
  return render(
    <RVViewerProvider value={viewer}>
      <ProjectsDashboard title="Projects" {...props}>
        <div data-testid="body">body</div>
      </ProjectsDashboard>
    </RVViewerProvider>,
  );
}

describe('ProjectsDashboard shell', () => {
  it('is hidden — not unmounted — while the store says closed', () => {
    renderShell();
    // Kept in the DOM so reopening is instant and resumes the exact view
    // (tree expansion, scroll, selection); `display: none` keeps it out of
    // the accessibility tree and the tab order all the same.
    expect(screen.getByTestId('body')).not.toBeVisible();
    expect(screen.queryByRole('region', { name: 'Projects' })).toBeNull();
  });

  it('renders its body and title once opened', () => {
    openProjectsDashboard();
    renderShell();
    expect(screen.getByTestId('body')).toBeTruthy();
    expect(screen.getByText('Projects')).toBeTruthy();
  });

  it('offers the back arrow only when a caller supplies onBack', () => {
    openProjectsDashboard();
    const { unmount } = renderShell();
    // The list screen is the top of the drill-down: no way up, so no arrow.
    expect(screen.queryByLabelText('Back to projects')).toBeNull();
    unmount();

    const onBack = vi.fn();
    renderShell({ onBack });
    fireEvent.click(screen.getByLabelText('Back to projects'));
    expect(onBack).toHaveBeenCalledTimes(1);
    // Going up a level must not also dismiss the dashboard.
    expect(getProjectsDashboardSnapshot().open).toBe(true);
  });

  it('is announced as a labelled region, not a dialog', () => {
    openProjectsDashboard();
    renderShell();
    expect(screen.getByRole('region', { name: 'Projects' })).toBeTruthy();
    // A dialog role would imply a focus trap and an inert background; neither
    // is true here and both would strand a mobile user (§3.1).
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes on Escape', () => {
    openProjectsDashboard();
    renderShell();
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  it('closes via the explicit close button', () => {
    openProjectsDashboard();
    renderShell();
    fireEvent.click(screen.getByLabelText('Close'));
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  it('removes its key listener on unmount', () => {
    openProjectsDashboard();
    const { unmount } = renderShell();
    unmount();
    // Re-open, then fire Escape: with a leaked listener from the unmounted
    // tree this would still be handled and close the freshly opened overlay.
    openProjectsDashboard();
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(getProjectsDashboardSnapshot().open).toBe(true);
  });
});
