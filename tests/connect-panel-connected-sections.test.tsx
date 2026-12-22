// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ConnectPanel } from '../src/core/hmi/ConnectPanel';
import { _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';

const gateway = vi.hoisted(() => ({ snapshot: null as ReturnType<typeof getConnectSnapshot> | null }));
vi.mock('../src/core/hmi/connect-state', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...actual, getConnectSnapshot: () => gateway.snapshot ?? actual.getConnectSnapshot() };
});
// Keep this test focused on the panel's mounting rule; the sections have their own tests.
vi.mock('../src/core/hmi/connect-performance-summary', () => ({
  ConnectPerformanceSummary: () => <button>Performance: High</button>,
}));

await import('../src/core/hmi/connect-performance-summary');

beforeEach(() => {
  gateway.snapshot = null;
  _resetConnectStore();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
    status: 404, headers: { 'Content-Type': 'application/json' },
  })));
});
afterEach(() => {
  cleanup();
  gateway.snapshot = null;
  _resetConnectStore();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('shows only the compact summary while connected and reachable, preserving connection notices', async () => {
  const base = getConnectSnapshot();
  const leftPanelManager = new LeftPanelManager();
  leftPanelManager.open('connect', 360);
  const viewer = {
    leftPanelManager, signalStore: null, registry: null, signalBindingManager: undefined,
    loadTrust: { trusted: true }, lastLoadResult: null, getPlugin: () => undefined,
  } as unknown as RVViewer;
  const panel = () => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>
    <ConnectPanel />
  </RVViewerProvider></ThemeProvider>;
  const notice = 'This gateway needs a license before it serves signals.';
  gateway.snapshot = { ...base, state: 'error', errorMessage: notice };
  const view = render(panel());
  expect(screen.getByText(notice)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Performance: High' })).toBeNull();
  expect(screen.queryByLabelText('Output signal')).toBeNull();

  gateway.snapshot = { ...base, state: 'connected', gatewayUnreachable: false };
  view.rerender(panel());
  await act(async () => { await import('../src/core/hmi/connect-performance-summary'); });
  const performance = await screen.findByRole('button', { name: 'Performance: High' }, { timeout: 5000 });
  expect(performance.closest('[data-window-header]')).toBeTruthy();
  expect(document.querySelector('.MuiPopover-root')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Low' })).toBeNull();
  expect(screen.queryByLabelText('Output signal')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Measure' })).toBeNull();

  gateway.snapshot = { ...base, state: 'connected', gatewayUnreachable: true };
  view.rerender(panel());
  expect(screen.getByText(/The CONNECT gateway stopped responding/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Performance: High' })).toBeNull();

  gateway.snapshot = { ...base, state: 'disconnected' };
  view.rerender(panel());
  expect(screen.getByText('Connect this viewer to real automation')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Performance: High' })).toBeNull();
});
