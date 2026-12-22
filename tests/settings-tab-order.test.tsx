// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Settings tabs render in ONE merged order: fixed tabs + plugin slots, grouped by
 * navigation group (fixed rank, plan-2320) and sorted by `order` inside a group.
 * The side navigation keeps `role="tab"` + `aria-selected`, so this file still reads
 * the selection the way it did with the MUI tab strip.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise ordering with the development Model settings section available.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { SETTINGS_LAST_TAB_KEY } from '../src/core/hmi/rv-storage-keys';
import { requestSettingsTab, clearRequestedSettingsTab } from '../src/core/hmi/settings-tab-store';
import { modeManagerDouble } from './fixtures/mode-manager-double';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/settings/VisualTab', () => ({ VisualTab: () => <div data-testid="visual-tab" /> }));
vi.mock('../src/core/hmi/settings/ModelTab', () => ({ BackupTab: () => <div data-testid="backup-tab" /> }));
vi.mock('../src/core/hmi/settings/McpTab', () => ({ McpTab: () => <div /> }));

const Stub = () => <div />;

afterEach(() => { cleanup(); localStorage.clear(); clearRequestedSettingsTab(); });

function mount(plugins: [string, string, number][]) {
  const uiRegistry = new UIPluginRegistry();
  for (const [id, label, order] of plugins) {
    uiRegistry.register({ id, slots: [{ slot: 'settings-tab', label, component: Stub, order }] });
  }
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


describe('SettingsPanel tab order', () => {
  it('interleaves plugin tabs by order and opens on the first visible tab', async () => {
    const uiRegistry = new UIPluginRegistry();
    for (const [id, label, order, group] of [
      ['features', 'Features', 800, 'developer'], ['stereo', 'Stereo 3D', 410, 'view'],
      ['spacemouse', 'SpaceMouse', 400, 'input'], ['startview', 'Start View', 110, 'view'],
    ] as const) {
      uiRegistry.register({ id, slots: [{ slot: 'settings-tab', label, component: Stub, order, group }] });
    }
    const viewer = {
      leftPanelManager: new LeftPanelManager(), uiRegistry, modes: modeManagerDouble(),
      getPlugin: (id: string) => (id === 'mcp-bridge' || id === 'multiuser' ? {} : null),
      on: () => () => undefined,
    };
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <RVViewerProvider value={viewer as never}><SettingsPanel onClose={vi.fn()} /></RVViewerProvider>
      </ThemeProvider>,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => t.textContent)).toEqual([
      'Visual', 'Start View', 'Stereo 3D', 'Mouse & Touch', 'SpaceMouse',
      'Interfaces', 'Multiuser', 'Simulation', 'Model', 'AI', 'Groups', 'Backup', 'Security',
      'Features', 'Dev Tools', 'Help & diagnostics',
    ]);
    // Default = first visible tab (Visual), no longer Backup.
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('visual-tab')).toBeInTheDocument();
  });

  it('reopens on the last selected tab (stable id), falls back when it is gone, request wins', async () => {
    const plugins: [string, string, number][] = [['spacemouse', 'SpaceMouse', 400]];
    const first = mount(plugins);
    expect(selected()).toBe('Visual');
    fireEvent.click(screen.getByRole('tab', { name: 'SpaceMouse' }));
    expect(localStorage.getItem(SETTINGS_LAST_TAB_KEY)).toBe('plugin:spacemouse');
    first.unmount();

    mount(plugins); // "reload": fresh state, same storage
    expect(selected()).toBe('SpaceMouse');
    cleanup();

    mount([]); // plugin gone -> first visible tab
    expect(selected()).toBe('Visual');
    cleanup();

    localStorage.setItem(SETTINGS_LAST_TAB_KEY, 'plugin:spacemouse');
    mount(plugins);
    act(() => { requestSettingsTab(8); }); // Groups
    expect(selected()).toBe('Groups');
  });
});
