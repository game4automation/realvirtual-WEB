// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2320 Phase 1 (9.1 + the Phase-1 cases of 9.10): the grouped side navigation
 * of the Settings panel — group rank, order inside a group, header-less single-item
 * groups, "More" for plugins without a known group, locks and mobile visibility,
 * the drill-in mode below the split width, keyboard and focus.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise navigation with the development Model settings section available.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ComponentType } from 'react';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { UISlotProps } from '../src/core/rv-ui-plugin';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { clearRequestedSettingsTab } from '../src/core/hmi/settings-tab-store';
import { modeManagerDouble } from './fixtures/mode-manager-double';

const env = vi.hoisted(() => ({ mobile: false, devTestApi: null as object | null }));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => env.mobile,
}));
vi.mock('../src/core/hmi/use-dev-test-api', () => ({ useDevTestApi: () => env.devTestApi }));
vi.mock('../src/core/hmi/settings/VisualTab', () => ({ VisualTab: () => <div data-testid="visual-tab" /> }));
vi.mock('../src/core/hmi/settings/ModelTab', () => ({ BackupTab: () => <div data-testid="backup-tab" /> }));
vi.mock('../src/core/hmi/settings/MouseTab', () => ({ MouseTab: () => <div data-testid="mouse-tab" /> }));
vi.mock('../src/core/hmi/settings/GroupsTab', () => ({ GroupsTab: () => <div data-testid="groups-tab" /> }));
vi.mock('../src/core/hmi/settings/McpTab', () => ({ McpTab: () => <div /> }));

const LS_WIDTH = 'rv-settings-panel-width';

function stub(testId: string): ComponentType<UISlotProps> {
  return () => <div data-testid={testId} />;
}

type PluginTab = { id: string; label: string; order: number; group?: string };

function mount(plugins: PluginTab[] = [], opts: { mcp?: boolean; multiuser?: boolean } = {}) {
  const uiRegistry = new UIPluginRegistry();
  for (const p of plugins) {
    uiRegistry.register({
      id: p.id,
      slots: [{ slot: 'settings-tab', label: p.label, component: stub(`body-${p.id}`), order: p.order, group: p.group }],
    });
  }
  const viewer = {
    leftPanelManager: new LeftPanelManager(), uiRegistry, modes: modeManagerDouble(),
    getPlugin: (id: string) => ((id === 'mcp-bridge' && opts.mcp !== false) || (id === 'multiuser' && opts.multiuser !== false) ? {} : null),
    on: () => () => undefined,
  };
  const utils = render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><SettingsPanel onClose={vi.fn()} /></RVViewerProvider>
    </ThemeProvider>,
  );
  return { ...utils, uiRegistry };
}

const tabLabels = () => screen.getAllByRole('tab').map(t => t.textContent);
const groupHeaders = () => Array.from(document.querySelectorAll('[data-testid^="settings-nav-group-"]')).map(h => h.textContent);
const selected = () => screen.getAllByRole('tab').find(t => t.getAttribute('aria-selected') === 'true')?.textContent;

const PRODUCT_PLUGINS: PluginTab[] = [
  { id: 'startview', label: 'Start View', order: 110, group: 'view' },
  { id: 'spacemouse', label: 'SpaceMouse', order: 400, group: 'input' },
  { id: 'stereo', label: 'Stereo 3D', order: 410, group: 'view' },
  { id: 'features', label: 'Features', order: 800, group: 'developer' },
  { id: 'x', label: 'Extra', order: 500 },
];

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearRequestedSettingsTab();
  setAppConfig({});
  env.mobile = false;
  env.devTestApi = null;
});

describe('Settings side navigation', () => {
  it('renders groups in fixed rank with items sorted by order inside', () => {
    mount(PRODUCT_PLUGINS);
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
    // Simulation / Model / AI / Help each hold one item and need no group header.
    expect(groupHeaders()).toEqual(['View', 'Input', 'Connectivity', 'Project', 'More', 'Developer']);
    expect(tabLabels()).toEqual([
      'Visual', 'Start View', 'Stereo 3D',
      'Mouse & Touch', 'SpaceMouse',
      'Interfaces', 'Multiuser',
      'Simulation', 'Model', 'AI',
      'Groups', 'Backup',
      'Extra', 'Security',
      'Features', 'Dev Tools',
      'Help & diagnostics',
    ]);
    // Opens on the first visible section, as before.
    expect(selected()).toBe('Visual');
  });

  it('puts a plugin without group or with an unknown group into More', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mount([
      { id: 'a', label: 'Alpha', order: 600 },
      { id: 'b', label: 'Beta', order: 550, group: 'no-such-group' },
    ]);
    expect(groupHeaders()).toContain('More');
    const labels = tabLabels();
    // More sits after Project (Backup) and before Developer (Dev Tools); order sorts inside.
    expect(labels.slice(labels.indexOf('Backup') + 1, labels.indexOf('Dev Tools'))).toEqual(['Beta', 'Alpha', 'Security']);
    warn.mockRestore();
  });

  it('hides a group whose items are all locked (groups + model locked → no Project header)', () => {
    setAppConfig({ lockedTabs: ['groups', 'model'] });
    mount();
    expect(groupHeaders()).not.toContain('Project');
    expect(tabLabels()).not.toContain('Groups');
    expect(tabLabels()).not.toContain('Backup');
  });

  it("keeps today's visibility: mobile hides Dev Tools, Features stays; Tests only with a dev test API", () => {
    env.devTestApi = {};
    const desktop = mount(PRODUCT_PLUGINS);
    expect(tabLabels()).toEqual(expect.arrayContaining(['Dev Tools', 'Tests', 'Features']));
    desktop.unmount();

    env.devTestApi = null;
    const noApi = mount(PRODUCT_PLUGINS);
    expect(tabLabels()).not.toContain('Tests');
    expect(tabLabels()).toContain('Dev Tools');
    noApi.unmount();

    env.mobile = true;
    env.devTestApi = {};
    mount(PRODUCT_PLUGINS);
    expect(tabLabels()).not.toContain('Dev Tools');
    expect(tabLabels()).not.toContain('Tests');
    expect(tabLabels()).toContain('Features');
    expect(tabLabels()).toContain('AI'); // the only mobile entry to the bridge
  });

  it('drill-in below 600 px: list first, tap opens section, back returns, Escape returns', async () => {
    localStorage.setItem(LS_WIDTH, '500');
    mount(PRODUCT_PLUGINS);
    // List first: no body, every item is in the list.
    expect(screen.getByTestId('settings-nav')).toHaveAttribute('data-variant', 'list');
    expect(screen.queryByRole('tabpanel')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Groups' }));
    expect(await screen.findByTestId('groups-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Groups' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByTestId('settings-nav')).toBeInTheDocument();
    expect(screen.queryByTestId('groups-tab')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'SpaceMouse' }));
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('body-spacemouse'), { key: 'Escape' });
    expect(screen.getByTestId('settings-nav')).toBeInTheDocument();
  });

  it('mobile uses the drill-in list at any width', () => {
    env.mobile = true;
    mount(PRODUCT_PLUGINS);
    expect(screen.getByTestId('settings-nav')).toHaveAttribute('data-variant', 'list');
  });

  it('nav is a vertical tablist with arrow-key navigation (headers skipped)', async () => {
    mount(PRODUCT_PLUGINS);
    const tabs = screen.getAllByRole('tab');
    // Roving tab stop on the selected item.
    expect(tabs.filter(t => t.tabIndex === 0).map(t => t.textContent)).toEqual(['Visual']);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Start View');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('Help & diagnostics');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Visual'); // wraps
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('Help & diagnostics');
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement?.textContent).toBe('Visual');
    // Moving the focus does not select; Enter does.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(selected()).toBe('Visual');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(selected()).toBe('Start View');
    expect(await screen.findByTestId('body-startview')).toBeInTheDocument();
    // The body is the tabpanel the selected tab controls.
    const panel = screen.getByRole('tabpanel');
    expect(screen.getByRole('tab', { name: 'Start View' })).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { name: 'Start View' }).id);
  });

  it('focus: drill-in moves focus to Back; Back returns it to the opened item; wide mode keeps it in the nav', async () => {
    localStorage.setItem(LS_WIDTH, '500');
    const narrow = mount(PRODUCT_PLUGINS);
    const item = screen.getByRole('tab', { name: 'Interfaces' });
    item.focus();
    fireEvent.click(item);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Interfaces' }));
    narrow.unmount();

    localStorage.removeItem(LS_WIDTH);
    mount(PRODUCT_PLUGINS);
    const wideItem = screen.getByRole('tab', { name: 'Mouse & Touch' });
    wideItem.focus();
    fireEvent.click(wideItem);
    expect(await screen.findByTestId('mouse-tab')).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Mouse & Touch' }));
    expect(within(screen.getByTestId('settings-nav')).getByRole('tab', { name: 'Mouse & Touch' })).toHaveAttribute('aria-selected', 'true');
  });

  it('width change across 600 px: a section open in wide mode stays open in drill-in', async () => {
    mount(PRODUCT_PLUGINS);
    fireEvent.click(screen.getByRole('tab', { name: 'SpaceMouse' }));
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav')).toHaveAttribute('data-variant', 'column');

    // Drag the panel's resize handle from 700 px down to 500 px.
    const handle = Array.from(document.querySelectorAll<HTMLElement>('[data-ui-panel] *'))
      .find(el => getComputedStyle(el).cursor === 'col-resize')!;
    expect(handle).toBeTruthy();
    act(() => {
      fireEvent.pointerDown(handle, { clientX: 1000 });
      document.dispatchEvent(new PointerEvent('pointermove', { clientX: 800 }));
      document.dispatchEvent(new PointerEvent('pointerup', { clientX: 800 }));
    });
    expect(localStorage.getItem(LS_WIDTH)).toBe('500');
    expect(screen.queryByTestId('settings-nav')).toBeNull();
    expect(screen.getByRole('heading', { name: 'SpaceMouse' })).toBeInTheDocument();
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();

    // Back in drill-in, then widen again: the column layout returns with the section.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    const handle2 = Array.from(document.querySelectorAll<HTMLElement>('[data-ui-panel] *'))
      .find(el => getComputedStyle(el).cursor === 'col-resize')!;
    act(() => {
      fireEvent.pointerDown(handle2, { clientX: 800 });
      document.dispatchEvent(new PointerEvent('pointermove', { clientX: 1000 }));
      document.dispatchEvent(new PointerEvent('pointerup', { clientX: 1000 }));
    });
    expect(screen.getByTestId('settings-nav')).toHaveAttribute('data-variant', 'column');
    expect(selected()).toBe('SpaceMouse');
  });
  it('preserves an active search across the 600px width boundary', async () => {
    mount();
    const field = screen.getByRole('textbox', { name: 'Search settings' });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'shadow' } });
    await screen.findByText('Lighting & Shadows');
    const handle = Array.from(document.querySelectorAll<HTMLElement>('[data-ui-panel] *')).find(el => getComputedStyle(el).cursor === 'col-resize')!;
    act(() => {
      fireEvent.pointerDown(handle, { clientX: 1000 });
      document.dispatchEvent(new PointerEvent('pointermove', { clientX: 800 }));
      document.dispatchEvent(new PointerEvent('pointerup', { clientX: 800 }));
    });
    expect(localStorage.getItem(LS_WIDTH)).toBe('500');
    expect(field).toHaveValue('shadow');
    expect(screen.getByText('Lighting & Shadows')).toBeVisible();
  });

});
