// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import DocumentSettingsTab from '../src/core/hmi/settings/DocumentSettingsTab';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { requestSettingsSection, clearRequestedSettingsTab } from '../src/core/hmi/settings-tab-store';
import { FIXED_SETTINGS_SECTIONS } from '../src/core/hmi/settings-sections';
import { FIXED_SETTINGS_SEARCH } from '../src/core/hmi/settings/settings-search-index';
import { buildSettingsSearchItems, matchSettings } from '../src/core/hmi/settings/settings-search';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { ensureSceneSettingsCommandsRegistered, SET_PHYSICS_ENABLED_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';

vi.mock('../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/settings/VisualTab', () => ({ VisualTab: () => <div /> }));
vi.mock('../src/core/hmi/settings/ModelTab', () => ({ BackupTab: () => <div data-testid="backup-tab" /> }));

const originalConfig = getAppConfig();
afterEach(() => { cleanup(); clearRequestedSettingsTab(); setAppConfig(originalConfig); vi.restoreAllMocks(); });

async function mountPanel() {
  const f = await modelSettingsFixture();
  Object.assign(f.viewer, { uiRegistry: new UIPluginRegistry() });
  localStorage.setItem('rv-settings-panel-width', '900');
  requestSettingsSection('document');
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={f.viewer}>
    <SettingsPanel onClose={vi.fn()} />
  </RVViewerProvider></ThemeProvider>);
  return f;
}

describe('Settings > Model (plan-2523 §9.4)', () => {
  it('uses document for Model and keeps model for Backup', async () => {
    expect(FIXED_SETTINGS_SECTIONS.find(s => s.id === 'document')).toMatchObject({ label: 'Model', group: 'model' });
    expect(FIXED_SETTINGS_SECTIONS.find(s => s.id === 'model')).toMatchObject({ label: 'Backup', value: 0 });
    await mountPanel();
    expect(await screen.findByTestId('model-settings-group')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Model' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Backup' }));
    expect(await screen.findByTestId('backup-tab')).toBeTruthy();
  });

  it('lockedTabs hides the section and prevents a direct request from mounting it', async () => {
    setAppConfig({ ...originalConfig, lockedTabs: ['document'] });
    await mountPanel();
    expect(screen.queryByRole('tab', { name: 'Model' })).toBeNull();
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Backup' })).toBeTruthy();
  });

  it.each(['Step rate', 'Start view', 'Grid'])('the real search index finds %s under document', query => {
    const items = buildSettingsSearchItems(FIXED_SETTINGS_SECTIONS, FIXED_SETTINGS_SEARCH, []);
    expect(matchSettings(items, query).some(item => item.tabId === 'document')).toBe(true);
    const locked = buildSettingsSearchItems(FIXED_SETTINGS_SECTIONS.filter(s => s.id !== 'document'), FIXED_SETTINGS_SEARCH, []);
    expect(matchSettings(locked, query).some(item => item.tabId === 'document')).toBe(false);
  });

  it('without a loaded model displays the hint', async () => {
    const f = await modelSettingsFixture();
    Object.assign(f.viewer, { currentModelRoot: null });
    render(<RVViewerProvider value={f.viewer}><DocumentSettingsTab /></RVViewerProvider>);
    expect(screen.getByText('Open a model to see its settings.')).toBeTruthy();
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
  });

  it('restricted view keeps the group readable and hides its authoring controls', async () => {
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      await mountPanel();
      expect(await screen.findByTestId('model-settings-group')).toBeTruthy();
      expect(screen.queryByRole('combobox', { name: 'physicsEnabled' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Use current view' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Manage project libraries…' })).toBeNull();
    } finally { release(); }
  });

  it('binds the shared group to currentModelRoot even when a child is selected', async () => {
    const f = await mountPanel();
    ensureSceneSettingsCommandsRegistered();
    await commandRegistry.preload([SET_PHYSICS_ENABLED_COMMAND]);
    await act(async () => { f.editor.selectNode(f.viewer.registry!.getPathForNode(f.target)!, true); });
    const select = await screen.findByRole('combobox', { name: 'physicsEnabled' });
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'On' }));
    await screen.findByText('Takes effect when the model is loaded again');
    await waitFor(() => expect(getSceneSettings(f.root)?.physicsEnabled).toBe(true));
    expect(getSceneSettings(f.target)?.physicsEnabled).toBeUndefined();
  });
});

it('gate off hides Model even for a direct section request; gate on mounts it', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  await mountPanel();
  expect(screen.queryByRole('tab', { name: 'Model' })).toBeNull();
  expect(screen.queryByTestId('model-settings-group')).toBeNull();
  cleanup();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']);
  await mountPanel();
  expect(await screen.findByTestId('model-settings-group')).toBeTruthy();
});
