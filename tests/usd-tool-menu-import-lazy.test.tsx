// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { importProviderRegistry } from '../src/core/import/rv-import-provider';
import { UsdLiveLinkPlugin } from '../src/plugins/usd-live-link/usd-live-link-plugin';
import { LiveLinkStore } from '../src/plugins/usd-live-link/live-link-store';
import { UsdToolButton } from '../src/plugins/usd-live-link/UsdToolButton';
import { _resetWindowStack } from '../src/core/hmi/window-stack';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
import { useFeature } from '../../realvirtual-WebViewer-Private~/src/private-plugins';
import { register as registerUsd } from '../../realvirtual-WebViewer-Private~/src/features/usd-import.register';
import { budgeted } from './helpers/wait-budget';

// Observe dialog arrival independently of its file-picker and document machinery.
vi.mock('../src/plugins/unified-import/UnifiedImportDialog', () => ({
  UnifiedImportDialog: () => <div role="dialog" aria-label="Import fixture">{localStorage.getItem('rv.import.lastProvider')}</div>,
}));

let plugin: UsdLiveLinkPlugin | null = null;
beforeAll(async () => { await preloadWindowCommandsForTests(); });
afterEach(() => {
  cleanup(); plugin?.dispose(); plugin = null;
  importProviderRegistry.unregister('usd');
  localStorage.removeItem('rv.import.usd'); localStorage.removeItem('rv.import.lastProvider');
  _resetWindowStack(); vi.restoreAllMocks();
});

async function mount(startup: 'declared' | 'skipped' | 'absent' = 'declared') {
  plugin = new UsdLiveLinkPlugin({ store: new LiveLinkStore({ port: 8765, token: '', rateHz: 30 }) });
  const viewer = {
    uiRegistry: new UIPluginRegistry(), modes: { register: vi.fn(), activeMode: 'hmi' },
    on: () => () => {}, getPlugin: (id: string) => id === 'usd-live-link' ? plugin : undefined,
  } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(viewer, { features });
  if (startup !== 'absent') await useFeature(viewer, 'usd-import', async () => ({ register: registerUsd }));
  plugin.init(viewer);
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>
    <UsdToolButton viewer={viewer} />
  </RVViewerProvider></ThemeProvider>);
  fireEvent.click(screen.getByTestId('usd-tool-button'));
  // The menu is a React.lazy chunk (UsdToolButton): its first load can exceed findByRole's 1 s default under load.
  const row = await screen.findByRole('menuitem', { name: /Import USD scene/ }, { timeout: 15_000 });
  return { viewer, features, row };
}

describe('USD menu import activation outside the Editor', () => {
  it('offers the declared feature, waits for all command subscribers and then opens USD', async () => {
    const { features, row, viewer } = await mount();
    expect(features.isOnDemand('usd-import')).toBe(true);
    expect(features.isActive('usd-import')).toBe(false);
    expect(importProviderRegistry.get('usd')).toBeUndefined();
    expect(row.getAttribute('aria-disabled')).not.toBe('true');
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const activate = vi.fn();
    features.define({ id: 'fake-extra-tab', label: 'Extra', origin: 'core', activation: ['command:import.open'],
      load: async () => { await gate; return { activate }; },
    });
    const ensure = vi.spyOn(features, 'ensureForTrigger');
    fireEvent.click(row);
    await waitFor(() => expect(ensure).toHaveBeenCalledWith('command:import.open'), budgeted());
    expect(screen.queryByRole('dialog', { name: 'Import fixture' })).toBeNull();
    finish();
    expect(await screen.findByRole('dialog', { name: 'Import fixture' }, budgeted())).toHaveTextContent('usd');
    expect(activate).toHaveBeenCalledOnce();
    expect(viewer.modes.activeMode).toBe('hmi');
  }, 30_000);

  it('reports a provider missing after activation and never opens a dialog', async () => {
    const { features, row } = await mount();
    vi.spyOn(features, 'ensureForTrigger').mockResolvedValue(undefined);
    fireEvent.click(row);
    expect(await screen.findByText(/USD import is unavailable/)).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Import fixture' })).toBeNull();
    expect(localStorage.getItem('rv.import.lastProvider')).toBeNull();
  });

  it('reports a rejected load and never opens a dialog', async () => {
    const { features, row } = await mount();
    vi.spyOn(features, 'ensureForTrigger').mockRejectedValue(new Error('chunk offline'));
    fireEvent.click(row);
    expect(await screen.findByText(/import dialog could not be loaded.*chunk offline/)).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Import fixture' })).toBeNull();
  });

  it.each(['off', 'false', '0'])('USD=%s stays unavailable through the production startup path', async value => {
    localStorage.setItem('rv.import.usd', value);
    const { features, row } = await mount('skipped');
    expect(features.isDeclared('usd-import')).toBe(true);
    expect(features.isOnDemand('usd-import')).toBe(false);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(row);
    expect(importProviderRegistry.get('usd')).toBeUndefined();
    expect(screen.queryByRole('dialog', { name: 'Import fixture' })).toBeNull();
  });

  it('offers no enabled entry in a build without a declaration', async () => {
    const { row } = await mount('absent');
    expect(row.getAttribute('aria-disabled')).toBe('true');
  });

  it('also offers an already registered provider without an on-demand definition', async () => {
    const { row, features } = await mount('absent');
    const { createUsdImportProvider } = await import('../../realvirtual-WebViewer-Private~/src/plugins/import-providers/usd-import-provider');
    importProviderRegistry.register(createUsdImportProvider());
    await waitFor(() => expect(row.getAttribute('aria-disabled')).toBe('false'));
    expect(features.isOnDemand('usd-import')).toBe(false);
    fireEvent.click(row);
    expect(await screen.findByRole('dialog', { name: 'Import fixture' }, budgeted())).toHaveTextContent('usd');
  });
});
