// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2320 9.9 (Phase 1 part: navigation and body; the search part follows with
 * Phase 2). Settings is open on a plugin section, then — LIVE, while mounted —
 * (a) the plugin is switched off, (b) a mode change hides its modes-gated tab.
 * Its navigation entry and body vanish and the selection falls back to the first
 * visible section. (c) Locks are boot-time configuration: a tab locked before
 * mount is absent from navigation and body even when remembered and requested.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ComponentType } from 'react';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { UISlotProps } from '../src/core/rv-ui-plugin';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { SETTINGS_LAST_TAB_KEY } from '../src/core/hmi/rv-storage-keys';
import { clearRequestedSettingsTab, requestSettingsTab } from '../src/core/hmi/settings-tab-store';
import { activateContext, deactivateContext } from '../src/core/hmi/ui-context-store';
import { modeContext } from '../src/core/rv-mode-manager';
import { modeManagerDouble } from './fixtures/mode-manager-double';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/settings/VisualTab', () => ({ VisualTab: () => <div data-testid="body-visual" /> }));
vi.mock('../src/core/hmi/settings/MouseTab', () => ({ MouseTab: () => <div data-testid="body-mouse" /> }));
vi.mock('../src/core/hmi/settings/McpTab', () => ({ McpTab: () => <div /> }));

const stub = (testId: string): ComponentType<UISlotProps> => () => <div data-testid={testId} />;
const PLANNER = modeContext('planner');

function mount(uiRegistry: UIPluginRegistry) {
  const viewer = {
    leftPanelManager: new LeftPanelManager(), uiRegistry, modes: modeManagerDouble(),
    getPlugin: () => null, on: () => () => undefined,
  };
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><SettingsPanel onClose={vi.fn()} /></RVViewerProvider>
    </ThemeProvider>,
  );
}

const selected = () => screen.getAllByRole('tab').find(t => t.getAttribute('aria-selected') === 'true')?.textContent;
const labels = () => screen.getAllByRole('tab').map(t => t.textContent);

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearRequestedSettingsTab();
  setAppConfig({});
  deactivateContext(PLANNER);
});

describe('Settings lifecycle while open', () => {
  it('(a) plugin switched off: nav entry and body vanish, selection falls back', async () => {
    const uiRegistry = new UIPluginRegistry();
    uiRegistry.register({ id: 'spacemouse', slots: [{ slot: 'settings-tab', label: 'SpaceMouse', component: stub('body-spacemouse'), order: 400, group: 'input', settingsSearch: [{ label: 'Device calibration', keywords: ['calibrate'], anchor: 'calibration' }] }] });
    mount(uiRegistry);
    fireEvent.click(screen.getByRole('tab', { name: 'SpaceMouse' }));
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();

    const field = screen.getByRole('textbox', { name: 'Search settings' });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'calibrate' } });
    await screen.findByText('Device calibration');
    act(() => { uiRegistry.unregister('spacemouse'); });
    await waitFor(() => expect(screen.queryByText('Device calibration')).toBeNull());
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(labels()).not.toContain('SpaceMouse');
    expect(selected()).toBe('Visual');
    expect(await screen.findByTestId('body-visual')).toBeInTheDocument();
    // Suspense keeps the old body hidden until the lazy Visual body resolved; then it is gone.
    await waitFor(() => expect(screen.queryByTestId('body-spacemouse')).toBeNull());

    // Switched on again: it is back in the navigation, the fallback stays where it is.
    act(() => {
      uiRegistry.register({ id: 'spacemouse', slots: [{ slot: 'settings-tab', label: 'SpaceMouse', component: stub('body-spacemouse'), order: 400, group: 'input', settingsSearch: [{ label: 'Device calibration', keywords: ['calibrate'], anchor: 'calibration' }] }] });
    });
    expect(labels()).toContain('SpaceMouse');
  });

  it('(b) a mode change hides a modes-gated settings tab live', async () => {
    activateContext(PLANNER);
    const uiRegistry = new UIPluginRegistry();
    uiRegistry.register({
      id: 'planner-tools', modes: ['planner'],
      slots: [{ slot: 'settings-tab', label: 'Planner', component: stub('body-planner'), order: 600, settingsSearch: [{ label: 'Planner calibration', keywords: ['calibrate'], anchor: 'calibration' }] }],
    });
    mount(uiRegistry);
    fireEvent.click(screen.getByRole('tab', { name: 'Planner' }));
    expect(await screen.findByTestId('body-planner')).toBeInTheDocument();

    const field = screen.getByRole('textbox', { name: 'Search settings' });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'calibrate' } });
    await screen.findByText('Planner calibration');
    act(() => { deactivateContext(PLANNER); });
    await waitFor(() => expect(screen.queryByText('Planner calibration')).toBeNull());
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(labels()).not.toContain('Planner');
    expect(selected()).toBe('Visual');
    expect(await screen.findByTestId('body-visual')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('body-planner')).toBeNull());
  });

  it('(c) a tab locked before mount is absent from nav and body, even remembered and requested', async () => {
    setAppConfig({ lockedTabs: ['visual'] });
    localStorage.setItem(SETTINGS_LAST_TAB_KEY, 'visual');
    requestSettingsTab(1);
    mount(new UIPluginRegistry());
    expect(labels()).not.toContain('Visual');
    expect(screen.queryByTestId('body-visual')).toBeNull();
    expect(selected()).toBe('Mouse & Touch');
    expect(await screen.findByTestId('body-mouse')).toBeInTheDocument();
    const field = screen.getByRole('textbox', { name: 'Search settings' });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'shadow' } });
    expect(screen.queryByText('Lighting & Shadows')).toBeNull();
  });
});
