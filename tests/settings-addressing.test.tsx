// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2320 Phase 1 (9.2): every existing Settings address keeps landing on the same
 * body — the numeric `requestSettingsTab(n)` values (fixed 0..14, plugin 100 + i on
 * the UNFILTERED registry list), the new string ids, the stable plugin section id of
 * several declarations of one plugin, locks and the remembered last tab.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Release before imports so the fixed-section table includes Model during collection.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ComponentType } from 'react';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { UISlotEntry, UISlotProps } from '../src/core/rv-ui-plugin';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { SETTINGS_LAST_TAB_KEY } from '../src/core/hmi/rv-storage-keys';
import {
  clearRequestedSettingsTab, requestSettingsSection, requestSettingsTab,
} from '../src/core/hmi/settings-tab-store';
import { FIXED_SETTINGS_SECTIONS, pluginSectionId, resolveSettingsValue } from '../src/core/hmi/settings-sections';
import { modeManagerDouble } from './fixtures/mode-manager-double';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/use-dev-test-api', () => ({ useDevTestApi: () => ({}) }));
vi.mock('../src/core/hmi/settings/ModelTab', () => ({ BackupTab: () => <div data-testid="body-model" /> }));
vi.mock('../src/core/hmi/settings/DocumentSettingsTab', () => ({ default: () => <div data-testid="body-document" /> }));
vi.mock('../src/core/hmi/settings/MouseTab', () => ({ MouseTab: () => <div data-testid="body-mouse" /> }));
vi.mock('../src/core/hmi/settings/VisualTab', () => ({ VisualTab: () => <div data-testid="body-visual" /> }));
vi.mock('../src/core/hmi/settings/SimulationTab', () => ({ SimulationTab: () => <div data-testid="body-simulation" /> }));
vi.mock('../src/core/hmi/settings/InterfacesTab', () => ({ InterfacesTab: () => <div data-testid="body-interfaces" /> }));
vi.mock('../src/core/hmi/settings/MultiuserTab', () => ({ MultiuserTab: () => <div data-testid="body-multiuser" /> }));
vi.mock('../src/core/hmi/settings/McpTab', () => ({ McpTab: () => <div /> }));
vi.mock('../src/core/hmi/settings/ConnectChannelRow', () => ({ ConnectChannelRow: () => <div data-testid="body-mcp" /> }));
vi.mock('../src/core/hmi/settings/DevToolsTab', () => ({ DevToolsTab: () => <div data-testid="body-devtools" /> }));
vi.mock('../src/core/hmi/settings/TestsTab', () => ({ TestsTab: () => <div data-testid="body-tests" /> }));
vi.mock('../src/core/hmi/settings/GroupsTab', () => ({ GroupsTab: () => <div data-testid="body-groups" /> }));
vi.mock('../src/core/hmi/settings/HelpDiagnosticsTab', () => ({ HelpDiagnosticsTab: () => <div data-testid="body-help" /> }));
vi.mock('../src/core/hmi/settings/ScriptConsentList', () => ({ ScriptConsentList: () => <div data-testid="body-security" /> }));

const stub = (testId: string): ComponentType<UISlotProps> => () => <div data-testid={testId} />;

type Reg = { id: string; slots: UISlotEntry[]; modes?: string[] };

function registry(plugins: Reg[]): UIPluginRegistry {
  const uiRegistry = new UIPluginRegistry();
  for (const p of plugins) uiRegistry.register(p);
  return uiRegistry;
}

function mount(uiRegistry = new UIPluginRegistry()) {
  const viewer = {
    leftPanelManager: new LeftPanelManager(), uiRegistry, modes: modeManagerDouble(),
    getPlugin: (id: string) => (id === 'mcp-bridge' || id === 'multiuser' ? {} : null),
    on: () => () => undefined,
  };
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><SettingsPanel onClose={vi.fn()} /></RVViewerProvider>
    </ThemeProvider>,
  );
}

const selected = () => screen.getAllByRole('tab', { hidden: true }).find(t => t.getAttribute('aria-selected') === 'true')?.textContent;
const tab = (slot: Partial<UISlotEntry> & { label: string; component: ComponentType<UISlotProps> }): UISlotEntry =>
  ({ slot: 'settings-tab', ...slot });
const spacemouse: Reg = { id: 'spacemouse', slots: [tab({ label: 'SpaceMouse', component: stub('body-spacemouse'), order: 400, group: 'input' })] };

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearRequestedSettingsTab();
  setAppConfig({});
});

describe('Settings addressing', () => {
  it('maps all 13 fixed sections to their stable values', () => {
    expect(FIXED_SETTINGS_SECTIONS).toHaveLength(13);
    expect(Object.fromEntries(FIXED_SETTINGS_SECTIONS.map(s => [s.id, s.value]))).toEqual({
      model: 0, visual: 1, interfaces: 3, multiuser: 4, mcp: 5, devtools: 6, tests: 7,
      groups: 8, mouse: 9, simulation: 12, help: 13, security: 14, document: 15,
    });
  });

  it.each(FIXED_SETTINGS_SECTIONS.map(s => [s.value, s.id, s.label] as const))(
    'requestSettingsTab(%i) opens fixed section %s',
    async (value, id, label) => {
      mount();
      act(() => { requestSettingsTab(value); });
      expect(selected()).toBe(label);
      expect(await screen.findByTestId(`body-${id}`)).toBeInTheDocument();
      expect(localStorage.getItem(SETTINGS_LAST_TAB_KEY)).toBe(id);
    },
  );

  it('two settings-tab entries of one plugin get plugin:x and plugin:x#<idx>, both reachable by number and id', async () => {
    // Declaration 0 = settings tab A (order 300), 1 = a toolbar button, 2 = settings tab B (order 100):
    // B sorts first, but A is the FIRST declaration and owns plugin:x.
    const uiRegistry = registry([{
      id: 'x',
      slots: [
        tab({ label: 'Tab A', component: stub('body-a'), order: 300 }),
        { slot: 'toolbar-button', component: stub('button'), order: 10 },
        tab({ label: 'Tab B', component: stub('body-b'), order: 100 }),
      ],
    }]);
    const all = uiRegistry.getSettingsTabs();
    expect(all.map(e => e.label)).toEqual(['Tab B', 'Tab A']);
    expect(all.map(e => pluginSectionId(e, all))).toEqual(['plugin:x#2', 'plugin:x']);
    expect(resolveSettingsValue(100, uiRegistry)).toBe('plugin:x#2');
    expect(resolveSettingsValue(101, uiRegistry)).toBe('plugin:x');

    const first = mount(uiRegistry);
    act(() => { requestSettingsTab(100); });
    expect(await screen.findByTestId('body-b')).toBeInTheDocument();
    act(() => { requestSettingsTab(101); });
    expect(await screen.findByTestId('body-a')).toBeInTheDocument();
    act(() => { requestSettingsSection('plugin:x#2'); });
    expect(await screen.findByTestId('body-b')).toBeInTheDocument();
    expect(localStorage.getItem(SETTINGS_LAST_TAB_KEY)).toBe('plugin:x#2');
    first.unmount();

    // Both are remembered by their own id.
    mount(uiRegistry);
    expect(selected()).toBe('Tab B');
    fireEvent.click(screen.getByRole('tab', { name: 'Tab A' }));
    expect(localStorage.getItem(SETTINGS_LAST_TAB_KEY)).toBe('plugin:x');
    cleanup();
    mount(uiRegistry);
    expect(selected()).toBe('Tab A');
  });

  it('identity ignores a hidden first declaration: it still owns plugin:<id>', () => {
    const uiRegistry = registry([{
      id: 'y',
      slots: [
        tab({ label: 'Hidden', component: stub('body-hidden'), order: 100, visibilityId: 'y-hidden', visibilityRule: { shownOnlyIn: ['ctx-that-is-never-active'] } }),
        tab({ label: 'Shown', component: stub('body-shown'), order: 200 }),
      ],
    }]);
    const all = uiRegistry.getSettingsTabs();
    expect(all.map(e => pluginSectionId(e, all))).toEqual(['plugin:y', 'plugin:y#1']);
    mount(uiRegistry);
    const ids = screen.getAllByRole('tab').map(t => t.getAttribute('data-settings-nav-id'));
    expect(ids).toContain('plugin:y#1');
    expect(ids).not.toContain('plugin:y');
  });

  it('requestSettingsTab(100 + i) uses the unfiltered registry index like spacemouse/stereo do', async () => {
    // A modes-gated (hidden) tab with order 50 sorts BEFORE SpaceMouse; another visible
    // plugin follows it. The old filtered-index lookup opened "Other" here.
    const uiRegistry = registry([
      { id: 'gated', modes: ['planner'], slots: [tab({ label: 'Gated', component: stub('body-gated'), order: 50 })] },
      spacemouse,
      { id: 'other', slots: [tab({ label: 'Other', component: stub('body-other'), order: 450 })] },
    ]);
    const i = uiRegistry.getSettingsTabs().findIndex(e => e.pluginId === 'spacemouse');
    expect(i).toBe(1);
    mount(uiRegistry);
    expect(screen.queryByRole('tab', { name: 'Gated' })).toBeNull();
    act(() => { requestSettingsTab(100 + i); });
    expect(selected()).toBe('SpaceMouse');
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();
    expect(screen.queryByTestId('body-other')).toBeNull();
  });

  it('requestSettingsSection("plugin:spacemouse") opens the plugin section', async () => {
    mount(registry([spacemouse]));
    act(() => { requestSettingsSection('plugin:spacemouse'); });
    expect(selected()).toBe('SpaceMouse');
    expect(await screen.findByTestId('body-spacemouse')).toBeInTheDocument();
  });

  it('a request for a locked tab falls back to the first visible section', async () => {
    setAppConfig({ lockedTabs: ['groups'] });
    mount();
    act(() => { requestSettingsTab(8); });
    expect(selected()).toBe('Visual');
    expect(await screen.findByTestId('body-visual')).toBeInTheDocument();
    expect(screen.queryByTestId('body-groups')).toBeNull();
    expect(localStorage.getItem(SETTINGS_LAST_TAB_KEY)).toBeNull();
  });

  it('reopens the last tab by stable id (rv-settings-last-tab) without migration', async () => {
    localStorage.setItem(SETTINGS_LAST_TAB_KEY, 'plugin:spacemouse');
    const first = mount(registry([spacemouse]));
    expect(selected()).toBe('SpaceMouse');
    first.unmount();

    localStorage.setItem(SETTINGS_LAST_TAB_KEY, 'interfaces');
    mount(registry([spacemouse]));
    expect(selected()).toBe('Interfaces');
    expect(await screen.findByTestId('body-interfaces')).toBeInTheDocument();
  });

  it('drill-in mode with a pending request opens directly on the section', async () => {
    localStorage.setItem('rv-settings-panel-width', '480');
    requestSettingsTab(5);
    mount();
    expect(screen.queryByTestId('settings-nav')).toBeNull();
    // `hidden`: the AI consent dialog is modal and hides the rest from the a11y tree.
    expect(screen.getByRole('heading', { name: 'AI', hidden: true })).toBeInTheDocument();
    expect(await screen.findByTestId('body-mcp')).toBeInTheDocument();
  });
});
